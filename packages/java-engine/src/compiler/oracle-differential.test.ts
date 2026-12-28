import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  ORACLE_TIMEOUT_MS,
  isJavaOracleAvailable,
  resolveLocalJdk,
  WarmJavaOracle,
  type OracleSourceFile,
} from "../../../../tools/java-oracle/oracle-client.js";
import { HeapRecordKind } from "../vm/index.js";
import { analyzeProgram, typeToString, WRAPPER_TYPES, type PrimitiveName } from "../semantics/index.js";
import { compileAndRunJavaWithStdlib, getStdlibSources } from "../stdlib/index.js";
import { compileAndRunJava } from "./run.js";

// The first program waits for the JVM, which takes long on a busy machine.
vi.setConfig({ testTimeout: 30_000 });

interface DifferentialCase {
  readonly name: string;
  readonly files: readonly OracleSourceFile[];
  readonly mainClass?: string;
  readonly compactSource?: boolean;
  readonly expectCompileError?: boolean;
  readonly expectException?: string;
  /** Compiles the program together with the library of the workshop (lists, maps). */
  readonly withLibrary?: boolean;
}

const DIFFERENTIAL_CASES: readonly DifferentialCase[] = [
  // 1-4: Primitive Arithmetic, 32-bit int wraparound, 64-bit long, double, casts
  {
    name: "01: 32-bit int overflow, wraparound & MIN_VALUE / -1",
    files: [
      {
        name: "Main.java",
        source: `
          public class Main {
            public static void main(String[] args) {
              int max = Integer.MAX_VALUE;
              int min = Integer.MIN_VALUE;
              System.out.println(max + 1);
              System.out.println(min - 1);
              System.out.println(min / -1);
              System.out.println(min % -1);
              System.out.println(-7 / 2);
              System.out.println(-7 % 2);
            }
          }
        `,
      },
    ],
  },
  {
    name: "02: 64-bit long arithmetic & Long bounds",
    files: [
      {
        name: "Main.java",
        source: `
          public class Main {
            public static void main(String[] args) {
              long a = 1_000_000_000L * 5L;
              long b = a / 3L;
              long c = a % 3L;
              System.out.println(a);
              System.out.println(b);
              System.out.println(c);
              System.out.println(a > b);
              System.out.println(Long.MAX_VALUE + 1L == Long.MIN_VALUE);
            }
          }
        `,
      },
    ],
  },
  {
    name: "03: double arithmetic, formatting & narrowing/widening casts",
    files: [
      {
        name: "Main.java",
        source: `
          public class Main {
            public static void main(String[] args) {
              double a = 5.0;
              double b = 2.0;
              System.out.println(a / b);
              System.out.println(a - b);
              System.out.println(5.5 % 2.0);
              System.out.println((int) 3.9);
              System.out.println((int) -3.9);
              System.out.println((double) 7);
              System.out.println((long) 123456789012.75);
              char ch = (char) 65;
              System.out.println(ch);
              System.out.println((int) ch);
            }
          }
        `,
      },
    ],
  },
  {
    name: "04: bitwise & shift operators",
    files: [
      {
        name: "Main.java",
        source: `
          public class Main {
            public static void main(String[] args) {
              int x = 0b1010_1100;
              int y = 0x0F;
              System.out.println(x & y);
              System.out.println(x | y);
              System.out.println(x ^ y);
              System.out.println(~y);
              System.out.println(1 << 10);
              System.out.println(-16 >> 2);
              System.out.println(-16 >>> 2);
            }
          }
        `,
      },
    ],
  },

  // 5-8: Operators (short-circuit, ternary, inc/dec, compound assignment)
  {
    name: "05: short-circuit && and || prevent division by zero",
    files: [
      {
        name: "Main.java",
        source: `
          public class Main {
            public static void main(String[] args) {
              int d = 0;
              boolean a = (d != 0) && (10 / d > 1);
              boolean b = (d == 0) || (10 / d > 1);
              System.out.println(a);
              System.out.println(b);
            }
          }
        `,
      },
    ],
  },
  {
    name: "06: nested ternary operator & numeric promotion",
    files: [
      {
        name: "Main.java",
        source: `
          public class Main {
            static String classify(int n) {
              return n < 0 ? "neg" : (n == 0 ? "zero" : "pos");
            }
            public static void main(String[] args) {
              System.out.println(classify(-5));
              System.out.println(classify(0));
              System.out.println(classify(7));
              double v = true ? 3 : 4.5;
              System.out.println(v);
            }
          }
        `,
      },
    ],
  },
  {
    name: "07: prefix and postfix ++ / -- on locals and arrays",
    files: [
      {
        name: "Main.java",
        source: `
          public class Main {
            public static void main(String[] args) {
              int x = 5;
              System.out.println(x++);
              System.out.println(++x);
              System.out.println(x--);
              System.out.println(--x);
              int[] a = {10, 20};
              System.out.println(a[0]++);
              System.out.println(++a[1]);
              System.out.println(a[0] + " " + a[1]);
            }
          }
        `,
      },
    ],
  },
  {
    name: "08: compound assignments (+=, -=, *=, /=, %=, String +=)",
    files: [
      {
        name: "Main.java",
        source: `
          public class Main {
            public static void main(String[] args) {
              int x = 10;
              x += 5;
              x -= 3;
              x *= 4;
              x /= 6;
              x %= 5;
              System.out.println(x);
              String s = "A";
              s += 1;
              s += true;
              System.out.println(s);
            }
          }
        `,
      },
    ],
  },

  // 9-15: Control flow (if/else, while, do-while, for, enhanced-for, switch)
  {
    name: "09: if / else-if / else chains",
    files: [
      {
        name: "Main.java",
        source: `
          public class Main {
            static String grade(int pts) {
              if (pts >= 90) return "sehr gut";
              else if (pts >= 75) return "gut";
              else if (pts >= 50) return "ausreichend";
              else return "mangelhaft";
            }
            public static void main(String[] args) {
              System.out.println(grade(95));
              System.out.println(grade(80));
              System.out.println(grade(50));
              System.out.println(grade(20));
            }
          }
        `,
      },
    ],
  },
  {
    name: "10: while loop with break and continue",
    files: [
      {
        name: "Main.java",
        source: `
          public class Main {
            public static void main(String[] args) {
              int i = 0;
              int sum = 0;
              while (i < 20) {
                i++;
                if (i % 2 == 0) continue;
                if (i > 11) break;
                sum += i;
              }
              System.out.println(sum);
            }
          }
        `,
      },
    ],
  },
  {
    name: "11: do-while executes body at least once",
    files: [
      {
        name: "Main.java",
        source: `
          public class Main {
            public static void main(String[] args) {
              int n = 10;
              do {
                System.out.println(n);
                n++;
              } while (n < 5);
              System.out.println(n);
            }
          }
        `,
      },
    ],
  },
  {
    name: "12: nested for loops (multiplication table checksum)",
    files: [
      {
        name: "Main.java",
        source: `
          public class Main {
            public static void main(String[] args) {
              int total = 0;
              for (int i = 1; i <= 5; i++) {
                for (int j = 1; j <= 5; j++) {
                  total += i * j;
                }
              }
              System.out.println(total);
            }
          }
        `,
      },
    ],
  },
  {
    name: "13: enhanced for over int[], double[], String[]",
    files: [
      {
        name: "Main.java",
        source: `
          public class Main {
            public static void main(String[] args) {
              int[] nums = {2, 4, 6, 8};
              int sum = 0;
              for (int n : nums) sum += n;
              System.out.println(sum);
              String[] words = {"Hallo", "Informatik", "NRW"};
              for (String w : words) System.out.println(w);
            }
          }
        `,
      },
    ],
  },
  {
    name: "14: classic switch with fallthrough and break",
    files: [
      {
        name: "Main.java",
        source: `
          public class Main {
            static String test(int k) {
              String out = "";
              switch (k) {
                case 1:
                  out += "one-";
                case 2:
                  out += "two";
                  break;
                default:
                  out = "other";
              }
              return out;
            }
            public static void main(String[] args) {
              System.out.println(test(1));
              System.out.println(test(2));
              System.out.println(test(9));
            }
          }
        `,
      },
    ],
  },
  {
    name: "15: arrow switch statement & switch expression",
    files: [
      {
        name: "Main.java",
        source: `
          public class Main {
            static String dayType(int d) {
              return switch (d) {
                case 1, 2, 3, 4, 5 -> "weekday";
                case 6, 7 -> "weekend";
                default -> "invalid";
              };
            }
            public static void main(String[] args) {
              System.out.println(dayType(3));
              System.out.println(dayType(6));
              System.out.println(dayType(0));
              switch ("java") {
                case "py" -> System.out.println("python");
                case "java" -> System.out.println("matched-java");
                default -> System.out.println("none");
              }
            }
          }
        `,
      },
    ],
  },

  // 16-18: Recursion & NRW-Abitur Algorithms
  {
    name: "16: recursive Fibonacci and factorial",
    files: [
      {
        name: "Main.java",
        source: `
          public class Main {
            static int fib(int n) {
              if (n <= 1) return n;
              return fib(n - 1) + fib(n - 2);
            }
            static long fact(int n) {
              if (n <= 1) return 1L;
              return n * fact(n - 1);
            }
            public static void main(String[] args) {
              System.out.println(fib(12));
              System.out.println(fact(12));
            }
          }
        `,
      },
    ],
  },
  {
    name: "17: recursive Quicksort on int[]",
    files: [
      {
        name: "Main.java",
        source: `
          public class Main {
            static void qsort(int[] a, int lo, int hi) {
              if (lo >= hi) return;
              int pivot = a[(lo + hi) / 2];
              int i = lo;
              int j = hi;
              while (i <= j) {
                while (a[i] < pivot) i++;
                while (a[j] > pivot) j--;
                if (i <= j) {
                  int tmp = a[i];
                  a[i] = a[j];
                  a[j] = tmp;
                  i++;
                  j--;
                }
              }
              qsort(a, lo, j);
              qsort(a, i, hi);
            }
            public static void main(String[] args) {
              int[] arr = {42, 7, 19, 3, 99, 12, 1, 55, 7};
              qsort(arr, 0, arr.length - 1);
              for (int x : arr) {
                System.out.print(x + " ");
              }
              System.out.println();
            }
          }
        `,
      },
    ],
  },
  {
    name: "18: binary search on sorted int[]",
    files: [
      {
        name: "Main.java",
        source: `
          public class Main {
            static int binarySearch(int[] a, int target) {
              int lo = 0;
              int hi = a.length - 1;
              while (lo <= hi) {
                int mid = (lo + hi) >>> 1;
                if (a[mid] == target) return mid;
                if (a[mid] < target) lo = mid + 1;
                else hi = mid - 1;
              }
              return -1;
            }
            public static void main(String[] args) {
              int[] a = {1, 3, 5, 8, 13, 21, 34};
              System.out.println(binarySearch(a, 13));
              System.out.println(binarySearch(a, 1));
              System.out.println(binarySearch(a, 99));
            }
          }
        `,
      },
    ],
  },

  // 19-26: OOP, Inheritance, Virtual Dispatch, instanceof, Statics, Multi-File, var
  {
    name: "19: OOP class, instance fields, constructor & methods",
    files: [
      {
        name: "Main.java",
        source: `
          class Counter {
            int value = 10;
            Counter() {}
            Counter(int start) {
              this.value = start;
            }
            void inc(int by) {
              value += by;
            }
            int get() {
              return value;
            }
          }
          public class Main {
            public static void main(String[] args) {
              Counter c1 = new Counter();
              Counter c2 = new Counter(5);
              c1.inc(3);
              c2.inc(7);
              System.out.println(c1.get());
              System.out.println(c2.get());
            }
          }
        `,
      },
    ],
  },
  {
    name: "20: constructor chaining with this(...)",
    files: [
      {
        name: "Main.java",
        source: `
          class Box {
            int w;
            int h;
            Box(int side) {
              this(side, side);
            }
            Box(int w, int h) {
              this.w = w;
              this.h = h;
            }
            int area() {
              return w * h;
            }
          }
          public class Main {
            public static void main(String[] args) {
              Box sq = new Box(4);
              Box rect = new Box(3, 7);
              System.out.println(sq.area());
              System.out.println(rect.area());
            }
          }
        `,
      },
    ],
  },
  {
    name: "21: inheritance, super(...) constructor & super.method()",
    files: [
      {
        name: "Main.java",
        source: `
          class Vehicle {
            String brand;
            Vehicle(String brand) {
              this.brand = brand;
            }
            String describe() {
              return "Vehicle:" + brand;
            }
          }
          class Car extends Vehicle {
            int doors;
            Car(String brand, int doors) {
              super(brand);
              this.doors = doors;
            }
            String describe() {
              return super.describe() + "(" + doors + ")";
            }
          }
          public class Main {
            public static void main(String[] args) {
              Car c = new Car("VW", 5);
              System.out.println(c.describe());
            }
          }
        `,
      },
    ],
  },
  {
    name: "22: polymorphic virtual dispatch across Animal[]",
    files: [
      {
        name: "Main.java",
        source: `
          class Animal {
            String speak() { return "..."; }
          }
          class Dog extends Animal {
            String speak() { return "Wuff"; }
          }
          class Cat extends Animal {
            String speak() { return "Miau"; }
          }
          public class Main {
            public static void main(String[] args) {
              Animal[] zoo = { new Animal(), new Dog(), new Cat(), new Dog() };
              for (Animal a : zoo) {
                System.out.println(a.speak());
              }
            }
          }
        `,
      },
    ],
  },
  {
    name: "23: instanceof operator (exact, subtype, unrelated, null)",
    files: [
      {
        name: "Main.java",
        source: `
          class Base {}
          class Sub extends Base {}
          public class Main {
            public static void main(String[] args) {
              Base b = new Sub();
              Base plain = new Base();
              Base empty = null;
              System.out.println(b instanceof Base);
              System.out.println(b instanceof Sub);
              System.out.println(plain instanceof Sub);
              System.out.println(empty instanceof Base);
              System.out.println("hi" instanceof String);
            }
          }
        `,
      },
    ],
  },
  {
    name: "24: static fields, static initializers & static methods",
    files: [
      {
        name: "Main.java",
        source: `
          class IdGen {
            static int nextId = 100;
            static int next() {
              int cur = nextId;
              nextId++;
              return cur;
            }
          }
          public class Main {
            public static void main(String[] args) {
              System.out.println(IdGen.next());
              System.out.println(IdGen.next());
              System.out.println(IdGen.nextId);
            }
          }
        `,
      },
    ],
  },
  {
    name: "25: multi-file Java program (Point.java + Main.java)",
    files: [
      {
        name: "Point.java",
        source: `
          public class Point {
            int x;
            int y;
            public Point(int x, int y) {
              this.x = x;
              this.y = y;
            }
            public int manhattan() {
              return Math.abs(x) + Math.abs(y);
            }
          }
        `,
      },
      {
        name: "Main.java",
        source: `
          public class Main {
            public static void main(String[] args) {
              Point p = new Point(-3, 4);
              System.out.println(p.manhattan());
            }
          }
        `,
      },
    ],
  },
  {
    name: "26: var local variable type inference",
    files: [
      {
        name: "Main.java",
        source: `
          public class Main {
            public static void main(String[] args) {
              var n = 21;
              var d = 2.5;
              var s = "Ergebnis: ";
              System.out.println(s + (n * 2) + " / " + d);
            }
          }
        `,
      },
    ],
  },

  // 27-31: String, Math, Wrapper, Overloading
  {
    name: "27: String core methods",
    files: [
      {
        name: "Main.java",
        source: `
          public class Main {
            public static void main(String[] args) {
              String s = "  Hallo Java 21  ";
              String t = s.trim();
              System.out.println(t.length());
              System.out.println(t.charAt(0));
              System.out.println(t.substring(6));
              System.out.println(t.substring(6, 10));
              System.out.println(t.indexOf("Java"));
              System.out.println(t.toUpperCase());
              System.out.println(t.toLowerCase());
              System.out.println(t.contains("21"));
              System.out.println(t.startsWith("Hallo"));
              System.out.println(t.endsWith("21"));
              System.out.println(t.equals("Hallo Java 21"));
              System.out.println(t.equals("other"));
              System.out.println(t.replace("Java", "OIDE"));
            }
          }
        `,
      },
    ],
  },
  {
    name: "28: String concatenation with primitives & null",
    files: [
      {
        name: "Main.java",
        source: `
          public class Main {
            public static void main(String[] args) {
              String n = null;
              System.out.println("v=" + 42 + "," + 3.5 + "," + true + "," + 'X' + "," + n);
              System.out.println(1 + 2 + "3");
              System.out.println("1" + 2 + 3);
            }
          }
        `,
      },
    ],
  },
  {
    name: "29: Math static methods",
    files: [
      {
        name: "Main.java",
        source: `
          public class Main {
            public static void main(String[] args) {
              System.out.println(Math.abs(-42));
              System.out.println(Math.abs(-3.25));
              System.out.println(Math.min(10, 4));
              System.out.println(Math.max(10, 4));
              System.out.println(Math.sqrt(81.0));
              System.out.println(Math.pow(2.0, 10.0));
              System.out.println(Math.floor(3.7));
              System.out.println(Math.ceil(3.2));
              System.out.println(Math.round(3.5));
            }
          }
        `,
      },
    ],
  },
  {
    name: "30: Integer.parseInt, Integer.toString & Double.parseDouble",
    files: [
      {
        name: "Main.java",
        source: `
          public class Main {
            public static void main(String[] args) {
              int n = Integer.parseInt("1234");
              double d = Double.parseDouble("12.5");
              System.out.println(n + 6);
              System.out.println(Integer.toString(n).length());
              System.out.println(d * 2.0);
            }
          }
        `,
      },
    ],
  },
  {
    name: "31: method overloading (exact match vs widening)",
    files: [
      {
        name: "Main.java",
        source: `
          public class Main {
            static String pick(int x) { return "int:" + x; }
            static String pick(long x) { return "long:" + x; }
            static String pick(double x) { return "double:" + x; }
            public static void main(String[] args) {
              System.out.println(pick(5));
              System.out.println(pick(5L));
              System.out.println(pick(5.0));
              char c = 'A';
              System.out.println(pick(c));
            }
          }
        `,
      },
    ],
  },

  // 32-33: JEP 512 Compact Source Files (--release 25)
  {
    name: "32: JEP-512 compact_source void main() + IO.println",
    compactSource: true,
    files: [
      {
        name: "Main.java",
        source: `
          void main() {
            IO.println("Hallo JEP 512!");
            int sum = 0;
            for (int i = 1; i <= 10; i++) sum += i;
            IO.println(sum);
          }
        `,
      },
    ],
  },
  {
    name: "33: JEP-512 compact_source with top-level helper method & field",
    compactSource: true,
    files: [
      {
        name: "Main.java",
        source: `
          int factor = 3;
          int triple(int x) {
            return x * factor;
          }
          void main() {
            IO.println(triple(14));
          }
        `,
      },
    ],
  },

  // 34-36: Runtime Exceptions / Traps Parity
  {
    name: "34: ArithmeticException on division by zero",
    expectException: "ArithmeticException",
    files: [
      {
        name: "Main.java",
        source: `
          public class Main {
            public static void main(String[] args) {
              int a = 10;
              int b = 0;
              System.out.println(a / b);
            }
          }
        `,
      },
    ],
  },
  {
    name: "35: NullPointerException on null dereference",
    expectException: "NullPointerException",
    files: [
      {
        name: "Main.java",
        source: `
          class Node { int v; }
          public class Main {
            public static void main(String[] args) {
              Node n = null;
              System.out.println(n.v);
            }
          }
        `,
      },
    ],
  },
  {
    name: "36: ArrayIndexOutOfBoundsException on bad index",
    expectException: "ArrayIndexOutOfBoundsException",
    files: [
      {
        name: "Main.java",
        source: `
          public class Main {
            public static void main(String[] args) {
              int[] a = new int[3];
              System.out.println(a[5]);
            }
          }
        `,
      },
    ],
  },

  // 37-41: Compile-Time Error Rejection Parity
  {
    name: "37: compile error — type mismatch (int = String)",
    expectCompileError: true,
    files: [
      {
        name: "Main.java",
        source: `
          public class Main {
            public static void main(String[] args) {
              int x = "hello";
            }
          }
        `,
      },
    ],
  },
  {
    name: "38: compile error — missing return statement",
    expectCompileError: true,
    files: [
      {
        name: "Main.java",
        source: `
          public class Main {
            static int f(int x) {
              if (x > 0) return 1;
            }
            public static void main(String[] args) {}
          }
        `,
      },
    ],
  },
  {
    name: "39: compile error — duplicate local variable",
    expectCompileError: true,
    files: [
      {
        name: "Main.java",
        source: `
          public class Main {
            public static void main(String[] args) {
              int x = 1;
              int x = 2;
            }
          }
        `,
      },
    ],
  },
  {
    name: "40: compile error — final variable mutation",
    expectCompileError: true,
    files: [
      {
        name: "Main.java",
        source: `
          public class Main {
            public static void main(String[] args) {
              final int x = 1;
              x = 2;
            }
          }
        `,
      },
    ],
  },
  {
    name: "41: compile error — cyclic inheritance",
    expectCompileError: true,
    files: [
      {
        name: "Main.java",
        source: `
          class A extends B {}
          class B extends A {}
          public class Main {
            public static void main(String[] args) {}
          }
        `,
      },
    ],
  },

  // 42-64: Adversarial Review Regression Suite (all 14 JLS/VM/Compiler fixes)
  {
    name: "42: long[] array allocation, 64-bit load/store & enhanced-for",
    files: [
      {
        name: "Main.java",
        source: `
          public class Main {
            public static void main(String[] args) {
              long[] a = new long[3];
              a[0] = 1_000_000_000_000L;
              a[1] = -9_000_000_000_000L;
              a[2] = Long.MAX_VALUE;
              long sum = 0L;
              for (long x : a) {
                System.out.println(x);
                sum += x;
              }
              System.out.println(a.length);
              System.out.println(sum);
            }
          }
        `,
      },
    ],
  },
  {
    name: "43: 64-bit long bitwise, shifts, unary ~, int << long & shift compound assignments",
    files: [
      {
        name: "Main.java",
        source: `
          public class Main {
            public static void main(String[] args) {
              long a = 0x1234_5678_9ABC_DEF0L;
              long b = 0x0F0F_0F0F_0F0F_0F0FL;
              System.out.println(a & b);
              System.out.println(a | b);
              System.out.println(a ^ b);
              System.out.println(~a);
              System.out.println(1L << 40);
              System.out.println(-16L >> 2);
              System.out.println(-16L >>> 2);
              System.out.println(1 << 2L);
              int k = 1;
              k <<= 3L;
              System.out.println(k);
              long m = -1L;
              m >>>= 60;
              System.out.println(m);
            }
          }
        `,
      },
    ],
  },
  {
    name: "44: negative hex, binary, and octal integer & long literals",
    files: [
      {
        name: "Main.java",
        source: `
          public class Main {
            public static void main(String[] args) {
              System.out.println(-0x10);
              System.out.println(-0b101);
              System.out.println(-010);
              System.out.println(-0x1_0000_0000L);
              System.out.println(-0b1111L);
              System.out.println(-077L);
            }
          }
        `,
      },
    ],
  },
  {
    name: "45: JLS §15.26.2 local compound assignment evaluation order",
    files: [
      {
        name: "Main.java",
        source: `
          public class Main {
            public static void main(String[] args) {
              int x = 10;
              x += (x = 3);
              System.out.println(x);
              int y = 5;
              y *= (y = 2) + 1;
              System.out.println(y);
            }
          }
        `,
      },
    ],
  },
  {
    name: "46: JLS §15.12.2.5 pairwise overload specificity (class hierarchy)",
    files: [
      {
        name: "Main.java",
        source: `
          class A {}
          class B extends A {}
          class C extends B {}
          public class Main {
            static String f(A a) { return "A"; }
            static String f(B b) { return "B"; }
            public static void main(String[] args) {
              System.out.println(f(new C()));
              System.out.println(f(new A()));
            }
          }
        `,
      },
    ],
  },
  {
    name: "47: JLS §15.12.2.5 ambiguous overload rejected (int,double vs long,int)",
    expectCompileError: true,
    files: [
      {
        name: "Main.java",
        source: `
          public class Main {
            static void f(int a, double b) {}
            static void f(long a, int b) {}
            public static void main(String[] args) {
              f(1, 2);
            }
          }
        `,
      },
    ],
  },
  {
    name: "48: compile error — void expression in value context",
    expectCompileError: true,
    files: [
      {
        name: "Main.java",
        source: `
          public class Main {
            static void noop() {}
            public static void main(String[] args) {
              System.out.println(noop());
            }
          }
        `,
      },
    ],
  },
  {
    name: "49: runtime ClassCastException on invalid reference downcast",
    expectException: "ClassCastException",
    files: [
      {
        name: "Main.java",
        source: `
          class A {}
          class B extends A {}
          public class Main {
            public static void main(String[] args) {
              A a = new A();
              B b = (B) a;
              System.out.println(b);
            }
          }
        `,
      },
    ],
  },
  {
    name: "50: valid downcast, null cast & array instanceof without spurious NPE",
    files: [
      {
        name: "Main.java",
        source: `
          class A { int x = 7; }
          class B extends A { int y = 9; }
          public class Main {
            public static void main(String[] args) {
              A a = new B();
              B b = (B) a;
              System.out.println(b.y);
              B n = (B) null;
              System.out.println(n == null);
              Object o = new int[3];
              System.out.println(o instanceof String);
              System.out.println(o instanceof int[]);
              System.out.println(o instanceof double[]);
              System.out.println(o instanceof Object);
              int[] arr = (int[]) o;
              System.out.println(arr.length);
            }
          }
        `,
      },
    ],
  },
  {
    name: "51: String.concat(null) throws NullPointerException",
    expectException: "NullPointerException",
    files: [
      {
        name: "Main.java",
        source: `
          public class Main {
            public static void main(String[] args) {
              String s = "abc";
              System.out.println(s.concat(null));
            }
          }
        `,
      },
    ],
  },
  {
    name: "52: ((Object) null).equals(null) throws NullPointerException",
    expectException: "NullPointerException",
    files: [
      {
        name: "Main.java",
        source: `
          public class Main {
            public static void main(String[] args) {
              Object o = null;
              System.out.println(o.equals(null));
            }
          }
        `,
      },
    ],
  },
  {
    name: "53: ((Object) null).toString() throws NullPointerException",
    expectException: "NullPointerException",
    files: [
      {
        name: "Main.java",
        source: `
          public class Main {
            public static void main(String[] args) {
              Object o = null;
              System.out.println(o.toString());
            }
          }
        `,
      },
    ],
  },
  {
    name: "54: Math.round saturation for NaN, Infinity, -Infinity & large doubles",
    files: [
      {
        name: "Main.java",
        source: `
          public class Main {
            public static void main(String[] args) {
              System.out.println(Math.round(0.0 / 0.0));
              System.out.println(Math.round(1.0 / 0.0));
              System.out.println(Math.round(-1.0 / 0.0));
              System.out.println(Math.round(1e20));
              System.out.println(Math.round(-1e20));
              System.out.println(Math.round(-0.5));
              System.out.println(Math.round(3.5));
            }
          }
        `,
      },
    ],
  },
  {
    name: "55: Integer.parseInt rejects trailing garbage with NumberFormatException",
    expectException: "NumberFormatException",
    files: [
      {
        name: "Main.java",
        source: `
          public class Main {
            public static void main(String[] args) {
              System.out.println(Integer.parseInt("123abc"));
            }
          }
        `,
      },
    ],
  },
  {
    name: "56: Integer.parseInt rejects 32-bit overflow with NumberFormatException",
    expectException: "NumberFormatException",
    files: [
      {
        name: "Main.java",
        source: `
          public class Main {
            public static void main(String[] args) {
              System.out.println(Integer.parseInt("9999999999"));
            }
          }
        `,
      },
    ],
  },
  {
    name: "57: Double.parseDouble rejects trailing garbage with NumberFormatException",
    expectException: "NumberFormatException",
    files: [
      {
        name: "Main.java",
        source: `
          public class Main {
            public static void main(String[] args) {
              System.out.println(Double.parseDouble("12.3abc"));
            }
          }
        `,
      },
    ],
  },
  {
    name: "58: multi-dimensional array allocation (new int[2][3] & new String[2][2][2])",
    files: [
      {
        name: "Main.java",
        source: `
          public class Main {
            public static void main(String[] args) {
              int[][] m = new int[2][3];
              for (int i = 0; i < 2; i++) {
                for (int j = 0; j < 3; j++) {
                  m[i][j] = i * 10 + j;
                }
              }
              System.out.println(m[1][2]);
              System.out.println(m.length + "x" + m[0].length);
              String[][][] cube = new String[2][2][2];
              cube[1][0][1] = "ok";
              System.out.println(cube[1][0][1]);
            }
          }
        `,
      },
    ],
  },
  {
    name: "59: nested yield inside if/else within switch expression",
    files: [
      {
        name: "Main.java",
        source: `
          public class Main {
            static int eval(int k, int x) {
              return switch (k) {
                case 1 -> {
                  if (x > 0) {
                    yield x * 10;
                  } else {
                    yield -x;
                  }
                }
                default -> 0;
              };
            }
            public static void main(String[] args) {
              System.out.println(eval(1, 5));
              System.out.println(eval(1, -3));
              System.out.println(eval(2, 5));
            }
          }
        `,
      },
    ],
  },
  {
    name: "60: classic switch fallthrough definite-return CFG",
    files: [
      {
        name: "Main.java",
        source: `
          public class Main {
            static int map(int x) {
              switch (x) {
                case 1:
                case 2:
                  return 10;
                default:
                  return 20;
              }
            }
            public static void main(String[] args) {
              System.out.println(map(1));
              System.out.println(map(2));
              System.out.println(map(3));
            }
          }
        `,
      },
    ],
  },
  {
    name: "61: compile error — do-while with break does not always return",
    expectCompileError: true,
    files: [
      {
        name: "Main.java",
        source: `
          public class Main {
            static int f(int x) {
              do {
                if (x > 0) break;
                return 1;
              } while (true);
            }
            public static void main(String[] args) {}
          }
        `,
      },
    ],
  },
  {
    name: "62: compile error — enhanced-for variable shadows outer local",
    expectCompileError: true,
    files: [
      {
        name: "Main.java",
        source: `
          public class Main {
            public static void main(String[] args) {
              int x = 0;
              int[] a = {1, 2};
              for (int x : a) {
                System.out.println(x);
              }
            }
          }
        `,
      },
    ],
  },
  {
    name: "63: virtual bytecode toString() on println & string concatenation",
    files: [
      {
        name: "Main.java",
        source: `
          class Point {
            int x;
            int y;
            Point(int x, int y) { this.x = x; this.y = y; }
            public String toString() { return "(" + x + "," + y + ")"; }
          }
          class Point3D extends Point {
            int z;
            Point3D(int x, int y, int z) { super(x, y); this.z = z; }
            public String toString() { return "(" + x + "," + y + "," + z + ")"; }
          }
          public class Main {
            public static void main(String[] args) {
              Point p = new Point(2, 3);
              Point p3 = new Point3D(1, 2, 3);
              Point nil = null;
              Object o = p3;
              System.out.println(p);
              System.out.println("P=" + p);
              System.out.println(p3);
              System.out.println("O=" + o);
              System.out.println(nil);
              System.out.println("N=" + nil);
            }
          }
        `,
      },
    ],
  },
  {
    name: "64: RegAllocator scope watermark recovery across 30 sequential scoped blocks",
    files: [
      {
        name: "Main.java",
        source: `
          public class Main {
            public static void main(String[] args) {
              int total = 0;
              ${Array.from({ length: 30 }, (_, i) => `{ int a = ${i + 1}; int b = a * 2; int c = b + 1; for (int k = 0; k < 2; k++) { total += c + k; } }`).join("\n")}
              System.out.println(total);
            }
          }
        `,
      },
    ],
  },
];

/** Wraps statements in a `Main` class with a helper that prints arrays unambiguously. */
function textMethodSource(statements: string): string {
  return `
    public class Main {
      static void show(String[] parts) {
        String line = parts.length + ":";
        for (String part : parts) line += " [" + part + "]";
        System.out.println(line);
      }
      public static void main(String[] args) {
        ${statements}
      }
    }
  `;
}

/** Prints every character outside ASCII as a number, so that half surrogate pairs show, too. */
const SHOW_UNITS = `
      for (String part : parts) {
        String line = "";
        for (char c : part.toCharArray()) line += c < 128 ? "" + c : "<" + (int) c + ">";
        System.out.println("[" + line + "]");
      }
`;

const TEXT_METHOD_CASES: readonly { readonly name: string; readonly statements: string }[] = [
  {
    name: "String.replace with an empty search text",
    statements: `
      System.out.println("abc".replace("", "-"));
      System.out.println("[" + "".replace("", "-") + "]");
      System.out.println("abc".replace("", ""));
      System.out.println("a".replace("", "$&"));
      System.out.println("ab".replace("b", "$1"));
      System.out.println("x\\uD83D\\uDE00".replace("", "-").length());
    `,
  },
  {
    name: "String.split with plain separators, limit and empty parts",
    statements: `
      show("Anna,Ben,Cem".split(","));
      show("a,b,,c,,".split(","));
      show("a,b,,c,,".split(",", -1));
      show("a,b,,c,,".split(",", 0));
      show("a,b,,c,,".split(",", 1));
      show("a,b,,c,,".split(",", 2));
      show("a,b,,c,,".split(",", 4));
      show("a,b,,c,,".split(",", 99));
      show("".split(","));
      show("".split(""));
      show(",".split(","));
      show(",".split(",", -1));
      show(",a".split(","));
      show("kein Treffer".split(";"));
      show("a--b--c".split("--"));
    `,
  },
  {
    name: "String.split treats the separator as a regular expression",
    statements: `
      show("a.b.c".split("."));
      show("a.b.c".split("\\\\."));
      show("a|b".split("|"));
      show("a|b".split("\\\\|"));
      show("1 + 2 - 3".split("\\\\s*[+-]\\\\s*"));
      show(" viele   Leerzeichen hier ".split("\\\\s+"));
      show(" viele   Leerzeichen hier ".trim().split(" +"));
      show("a1b22c333".split("[0-9]+"));
      show("a1b22c333".split("\\\\d"));
      show("Hallo, Welt! Wie geht's?".split("[^A-Za-z]+"));
      show("x=1;y=2,z=3".split("[;,=]"));
      show("10:30:59".split("(:)"));
      show("einsUNDzweiODERdrei".split("UND|ODER"));
      show("aXbxc".split("[xX]"));
      show("a\\tb\\nc".split("[\\t\\n]"));
      show("boo:and:foo".split("o"));
      show("boo:and:foo".split("o", -1));
      show("Grüße aus Köln".split("\\\\W+"));
      show("Grüße aus Köln".split("\\\\P{L}+"));
      show("aaabbb".split("a{2}"));
      show("aaabbb".split("a+?"));
    `,
  },
  {
    name: "String.split with matches of width zero",
    statements: `
      show("Baum".split(""));
      show("Baum".split("", -1));
      show("Baum".split("", 3));
      show("abc".split("b*"));
      show("abc".split("b*", -1));
      show("abc".split("x*", 2));
      show("ab cd".split("\\\\b"));
      show("ab\\ncd\\n".split("$"));
      show("ab".split("^"));
      show("ab".split("a|b|", -1));
    `,
  },
  ...(
    [
      ["a \\uD801\\uDC00 b", ["\\\\P{L}+", "\\\\p{L}", "\\\\B|\\\\P{L}y"]],
      [
        "a\\uD83D\\uDE00b",
        [
          "", "x*", "[^\\uD83D\\uDE00]", "[^a]", ".", "\\\\W", "\\\\b", "\\\\B", "[^x]*?", "(\\uD83D\\uDE00)*",
          "\\uD83D\\uDE00", "\\\\uD83D\\\\uDE00", "\\uDE00", "\\uD83D", "[\\uDE00]", "\\uDE00b", "a\\uD83D", "[^\\uD83D]b",
          "|\\uDE00", "|[^x]", "\\\\B|xyz", "\\\\B|[^x]yz", "\\\\B|.yz", "\\\\B|\\\\wyz", "\\\\B|\\\\Syz", "\\\\B|[a-\\uFFFF]yz",
        ],
      ],
      ["\\uD83D\\uDE00x", ["\\uD83D\\uDE00y|[^\\uD83D\\uDE00]x"]],
      ["\\uDE00\\uD83Dx", [".x", "\\uDE00", "\\uD83D", "[^x]"]],
    ] as const
  ).flatMap(([text, patterns]) =>
    patterns.map((pattern) => ({
      name: `"${text}".split("${pattern}") and characters outside the Basic Multilingual Plane`,
      statements: `String[] parts = "${text}".split("${pattern}", -1); ${SHOW_UNITS}`,
    })),
  ),
  {
    name: "String.format with null instead of the values",
    statements: `
      String[] none = null;
      System.out.println(String.format("Hallo", none));
      System.out.println(String.format("%s %s %d %c %b %.1f%n%%", none));
      System.out.println(String.format("%3$s %<s|%5s|%-5s|%S|%x|%e", none));
      System.out.println(String.format("%.2s|%05d|%+d|%,d", none));
      System.out.println(String.format("%s %s", (Object[]) none));
      System.out.println(String.format("%s %s", null));
      System.out.println(String.format("%s", (String) null));
      System.out.printf("%s-%s%n", none);
    `,
  },
  {
    name: "null as a text",
    statements: `
      String s = null;
      System.out.println(s);
      System.out.println(String.valueOf((Object) null) + String.valueOf(s));
      System.out.println(String.join(", ", s) + String.join(", ", s, s) + String.join(", ", (String) null));
    `,
  },
  {
    name: "String comparison without case and lastIndexOf in all variants",
    statements: `
      System.out.println("Baum".equalsIgnoreCase("bAUM"));
      System.out.println("Baum".equalsIgnoreCase("Baume"));
      System.out.println("Baum".equalsIgnoreCase(null));
      System.out.println("ÄÖÜ".equalsIgnoreCase("äöü"));
      System.out.println("Straße".equalsIgnoreCase("STRASSE"));
      System.out.println("apfel".compareToIgnoreCase("Birne"));
      System.out.println("Apfel".compareToIgnoreCase("apfel"));
      System.out.println("Apfelbaum".compareToIgnoreCase("APFEL"));
      System.out.println("a_".compareToIgnoreCase("AB"));
      String s = "Ananas";
      System.out.println(s.lastIndexOf("na") + " " + s.lastIndexOf("na", 2) + " " + s.lastIndexOf("na", 0) + " " + s.lastIndexOf("na", -1) + " " + s.lastIndexOf("na", 99));
      System.out.println(s.lastIndexOf('a') + " " + s.lastIndexOf('a', 3) + " " + s.lastIndexOf('a', -5) + " " + s.lastIndexOf('x') + " " + s.lastIndexOf(97));
      System.out.println(s.lastIndexOf("") + " " + s.lastIndexOf("", 2) + " " + "".lastIndexOf(""));
      System.out.println(s.indexOf('n') + " " + s.indexOf('n', 2) + " " + s.indexOf('n', -3) + " " + s.indexOf('q') + " " + s.indexOf(-1));
      System.out.println(s.replace('a', 'o') + " " + s.replace("na", "NA"));
    `,
  },
  {
    name: "char[], repeat, isBlank and join",
    statements: `
      char[] letters = "Lager".toCharArray();
      System.out.println(letters.length + " " + letters[0]);
      for (int i = 0, j = letters.length - 1; i < j; i++, j--) {
        char tmp = letters[i];
        letters[i] = letters[j];
        letters[j] = tmp;
      }
      System.out.println(letters);
      System.out.print(letters);
      System.out.println();
      System.out.println(new String(letters) + String.valueOf(letters));
      System.out.println("".toCharArray().length);
      System.out.println("ab".repeat(3) + "|" + "ab".repeat(0) + "|" + "".repeat(5));
      System.out.println("".isBlank() + " " + " \\t\\n".isBlank() + " " + " x ".isBlank() + " " + "\\u00a0".isBlank());
      System.out.println(String.join(", ", "a", "b", "c"));
      System.out.println(String.join(", ", "a") + String.join("-"));
      String[] names = {"Anna", null, "Cem"};
      System.out.println(String.join("; ", names));
      System.out.println(String.join("", new String[0]) + "|");
    `,
  },
  {
    name: "Character tests and conversions",
    statements: `
      String text = "aZ7 ß\\tÄé_-9\\n²";
      for (int i = 0; i < text.length(); i++) {
        char c = text.charAt(i);
        System.out.println((int) c + " " + Character.isDigit(c) + Character.isLetter(c) + Character.isLetterOrDigit(c)
          + Character.isUpperCase(c) + Character.isLowerCase(c) + Character.isWhitespace(c)
          + " " + (int) Character.toUpperCase(c) + " " + (int) Character.toLowerCase(c));
      }
      System.out.println(Character.getNumericValue('7') + Character.getNumericValue('0'));
      System.out.println(Character.getNumericValue('a') + " " + Character.getNumericValue('Z') + " " + Character.getNumericValue('-'));
      System.out.println(Character.toUpperCase(97) + " " + Character.isDigit(50) + " " + Character.isLetter(-1));
      System.out.println(Character.toString('x') + Character.toUpperCase('y'));
      System.out.println(Character.toString('a' + 1) + Character.toString(65) + Character.toString(0x1F600) + Character.toString(0x10FFFF).length());
      System.out.println(Character.isWhitespace('\\u00a0') + " " + Character.isWhitespace('\\u2003'));
    `,
  },
  {
    name: "String.format with integers",
    statements: `
      System.out.println(String.format("%d|%5d|%-5d|%05d|%+d|% d|%,d|%(d", 42, 42, 42, 42, 42, 42, 1234567, -5));
      System.out.println(String.format("%d %d", 2147483647, -9223372036854775807L));
      System.out.println(String.format("%x %X %o %#x %#o %08x", 255, 255, 8, 255, 8, -255));
      System.out.println(String.format("%x", -1L));
      System.out.println(String.format("%010d|%,012d|%(08d", -42, -1234567, -42));
      System.out.println(String.format("%,09d %,08d %,010d", 1234, 1234, -1234));
      Integer boxed = 7;
      Object any = 8;
      System.out.println(String.format("%d %s %d", boxed, any, any));
    `,
  },
  {
    name: "String.format with decimal numbers rounds like Java",
    statements: `
      System.out.println(String.format("%f %.0f %.1f %.2f %.3f", 3.14159, 2.5, 0.25, 1.005, 2.0 / 3.0));
      System.out.println(String.format("%8.2f|%-8.2f|%08.2f|%+.1f|%,.2f|%(.1f", 3.14159, 3.14159, -3.14159, 2.0, 1234567.891, -2.0));
      System.out.println(String.format("%.1f %.1f %.0f %.0f %.0f %.2f", 0.15, 0.05, 0.5, 1.5, -0.4, 999.995));
      System.out.println(String.format("%,012.2f %,010.1f", 1234.5, -1234.5));
      System.out.println(String.format("%.20f %.3f", 0.1, 1.0e-10));
      System.out.println(String.format("%e %.2e %E %.0e %e", 12345.678, 0.00012345, 1.0e100, 9.5, 0.0));
      System.out.println(String.format("%g %g %.3g %g", 0.0001, 0.00001, 1234567.0, 0.0));
      System.out.println(String.format("%f %.1f %8.1f %+f", 0.0 / 0.0, 1.0 / 0.0, -1.0 / 0.0, 1.0 / 0.0));
      System.out.println(String.format("%s %s %s", 1.0, 1.0e10, 0.1 + 0.2));
    `,
  },
  {
    name: "String.format with text, characters, booleans, order and escapes",
    statements: `
      System.out.println(String.format("[%s] [%10s] [%-10s] [%.2s] [%6.3s] [%S]", "Hallo", "Hallo", "Hallo", "Hallo", "Hallo", "Straße"));
      System.out.println(String.format("%c%c%C|%3c|%-3c|", 'a', 98, 'c', 'x', 'y'));
      System.out.println(String.format("%b %B %b %b %6b", true, false, null, "x", 1 > 2));
      System.out.println(String.format("%s %d %.1f %c", null, null, null, null));
      System.out.println(String.format("%2$s %1$s %2$s", "Welt", "Hallo"));
      System.out.println(String.format("%s %<s %s", "a", "b"));
      System.out.println(String.format("100%% %5%|%-5%|"));
      System.out.println(String.format("Zeile%nEnde"));
      System.out.println(String.format("ohne Platzhalter", 1, 2));
      String[] row = {"x", "y"};
      System.out.println(String.format("%s-%s", row));
      System.out.printf("%-10s%5d%n", "Anna", 12);
      System.out.printf("%.2f Euro%n", 12.5);
      System.out.format("%s%n", "Ende");
      System.out.printf("fertig");
    `,
  },
];

/** Each statement ends with the given Java exception. */
const TEXT_EXCEPTION_CASES: readonly (readonly [statement: string, exception: string])[] = [
  [`"a".split("*");`, "PatternSyntaxException"],
  [`"a".split("(a");`, "PatternSyntaxException"],
  [`"a".split("a)");`, "PatternSyntaxException"],
  [`"a".split("[a");`, "PatternSyntaxException"],
  [`"a".split("a{2");`, "PatternSyntaxException"],
  [`"a".split("\\\\y");`, "PatternSyntaxException"],
  [`"a".split("[z-a]");`, "PatternSyntaxException"],
  [`String s = null; "a".split(s);`, "NullPointerException"],
  [`String s = null; s.split(",");`, "NullPointerException"],
  [`String s = null; s.equalsIgnoreCase("a");`, "NullPointerException"],
  [`String s = null; "a".compareToIgnoreCase(s);`, "NullPointerException"],
  [`String s = null; String.join(s, "a", "b");`, "NullPointerException"],
  [`char[] c = null; System.out.println(new String(c));`, "NullPointerException"],
  [`System.out.println((char[]) null);`, "NullPointerException"],
  [`String.valueOf(null);`, "NullPointerException"],
  [`String s = null; System.out.println(new String(s));`, "NullPointerException"],
  [`System.out.println(new String((String) null));`, "NullPointerException"],
  [`String[] parts = null; String.join(", ", parts);`, "NullPointerException"],
  [`String.format("%s %s", (String) null);`, "MissingFormatArgumentException"],
  [`String[] none = null; String.format("%<s", none);`, "MissingFormatArgumentException"],
  [`"a".repeat(-1);`, "IllegalArgumentException"],
  [`String.format("%d", 1.5);`, "IllegalFormatConversionException"],
  [`String.format("%f", 1);`, "IllegalFormatConversionException"],
  [`String.format("%d", "7");`, "IllegalFormatConversionException"],
  [`String.format("%d", 'c');`, "IllegalFormatConversionException"],
  [`String.format("%c", "c");`, "IllegalFormatConversionException"],
  [`String.format("%d %d", 1);`, "MissingFormatArgumentException"],
  [`String.format("%3$s", 1);`, "MissingFormatArgumentException"],
  [`String.format("100%");`, "UnknownFormatConversionException"],
  [`String.format("%i", 1);`, "UnknownFormatConversionException"],
  [`String.format("%-d", 1);`, "MissingFormatWidthException"],
  [`String.format("%-05d", 1);`, "IllegalFormatFlagsException"],
  [`String.format("%.2d", 1);`, "IllegalFormatPrecisionException"],
  [`String.format("%--5d", 1);`, "DuplicateFormatFlagsException"],
  [`String.format("%+s", "a");`, "FormatFlagsConversionMismatchException"],
  [`String.format("%5n");`, "IllegalFormatWidthException"],
  [`String.format("%c", -1);`, "IllegalFormatCodePointException"],
];

/** Java refuses to compile each of these statements. */
const TEXT_COMPILE_ERROR_CASES: readonly string[] = [
  `String.join(", ", null);`,
  `String.join(null, null);`,
  `new String(null);`,
  `new String(5);`,
  `new String("a", "b");`,
  `System.out.println(null);`,
  `System.out.print(null);`,
  `System.out.println("x=", 5);`,
  `System.out.print();`,
  `System.out.printf();`,
  `String.valueOf();`,
  `String.valueOf("a", "b");`,
  `String.join();`,
  `new Main().equals();`,
  `new Main().toString(1);`,
  `new Main().hashCode(1);`,
  `Integer x = 5; x.intValue(1);`,
];

const TEXT_DIFFERENTIAL_CASES: readonly DifferentialCase[] = [
  ...TEXT_METHOD_CASES.map(({ name, statements }) => ({
    name,
    files: [{ name: "Main.java", source: textMethodSource(statements) }],
  })),
  ...TEXT_EXCEPTION_CASES.map(([statement, exception]) => ({
    name: `${statement} throws ${exception}`,
    files: [{ name: "Main.java", source: textMethodSource(statement) }],
    expectException: exception,
  })),
  ...TEXT_COMPILE_ERROR_CASES.map((statement) => ({
    name: `${statement} does not compile`,
    files: [{ name: "Main.java", source: textMethodSource(statement) }],
    expectCompileError: true,
  })),
];

/**
 * Syntax whose parts were once skipped or computed wrongly. Every source has a class `Main`; the
 * cases also use lists and maps, so they run together with the library of the workshop.
 */
const LANGUAGE_CASES: readonly (Pick<DifferentialCase, "name" | "expectException"> & {
  readonly source: string;
})[] = [
  {
    name: "default methods: inherited, overridden, diamond and Interface.super",
    source: `
      interface Named {
        String name();
        default String hello() { return "Hallo " + name(); }
        default int rank() { return 1; }
      }
      interface Loud extends Named {
        default String hello() { return Named.super.hello().toUpperCase() + "!"; }
      }
      interface Tagged extends Named { default String tag() { return "#" + name() + rank(); } }
      class Plain implements Named { public String name() { return "Plain"; } }
      class Both implements Tagged, Loud {
        public String name() { return "Both"; }
        public int rank() { return Loud.super.rank() + 10; }
      }
      class Child extends Both {
        public String name() { return "Child"; }
        public String hello() { return super.hello() + "?"; }
      }
      interface Left { default String who() { return "left"; } }
      interface Right { default String who() { return "right"; } }
      class Middle implements Left, Right {
        public String who() { return Left.super.who() + "+" + Right.super.who(); }
      }
      abstract class Base implements Named { public int rank() { return 5; } }
      class FromBase extends Base { public String name() { return "FromBase"; } }
      class Hidden { public String who() { return "class"; } }
      class ClassWins extends Hidden implements Left { }
      enum Color implements Named { RED, BLUE }
      record Point(int x, int y) implements Named {
        public String name() { return "P" + x + y; }
      }
      public class Main {
        static void show(Named n) { System.out.println(n.hello() + " " + n.rank()); }
        public static void main(String[] args) {
          show(new Plain());
          show(new Both());
          show(new Child());
          show(new FromBase());
          show(Color.BLUE);
          show(new Point(1, 2));
          System.out.println(new Both().tag() + " " + new Child().tag());
          Left middle = new Middle();
          Left classWins = new ClassWins();
          System.out.println(middle.who() + " " + classWins.who() + " " + new ClassWins().who());
        }
      }
    `,
  },
  {
    name: "generic interfaces and classes: default methods and overrides with the actual type",
    source: `
      interface Box<T> {
        T get();
        void put(T t);
        default String text() { return "[" + get() + "]"; }
        default boolean holds(T t) { return get().equals(t); }
      }
      class WordBox implements Box<String> {
        private String s = "";
        public String get() { return s; }
        public void put(String t) { s = s + t; }
      }
      abstract class Animal<K> {
        abstract String sound(K k);
        String twice(K k) { return sound(k) + sound(k); }
      }
      class Dog extends Animal<Integer> { String sound(Integer n) { return "wau" + n; } }
      class LoudDog extends Dog {
        String sound(Integer n) { return super.sound(n).toUpperCase(); }
      }
      public class Main {
        public static void main(String[] args) {
          Box<String> b = new WordBox();
          b.put("a");
          b.put("b");
          System.out.println(b.text() + b.holds("ab") + b.holds("x"));
          Animal<Integer> a = new LoudDog();
          System.out.println(a.twice(3) + new Dog().twice(4));
        }
      }
    `,
  },
  {
    name: "private and static methods are not overridden",
    source: `
      class A {
        private String f() { return "A.f"; }
        String g() { return f(); }
        static String s() { return "A.s"; }
        String t() { return s(); }
      }
      class B extends A {
        String f() { return "B.f"; }
        static String s() { return "B.s"; }
        String u() { return s() + super.g(); }
      }
      class C extends B { String f() { return "C.f" + super.f(); } }
      interface I {
        private int p() { return 7; }
        default int q() { return p() * 2; }
        static int r() { return 9; }
      }
      class J implements I { int p() { return 1; } }
      public class Main {
        public static void main(String[] args) {
          System.out.println(new B().g() + new C().g() + new C().f() + new B().t() + new B().u());
          System.out.println(new J().q() + " " + I.r() + " " + new J().p());
        }
      }
    `,
  },
  {
    name: "super calls never reach the own override",
    source: `
      class A {
        String n = "a";
        public String toString() { return "A(" + n + ")"; }
        String f() { return "A.f"; }
        String g() { return "A.g" + f(); }
      }
      class B extends A {
        public String toString() { return "B<" + super.toString() + ">"; }
        String f() { return "B.f" + super.f(); }
      }
      class M extends B { }
      class C extends M {
        public String toString() { return "C<" + super.toString() + ">"; }
        String f() { return "C.f" + super.f(); }
        String g() { return "C.g" + super.g(); }
      }
      class P {
        int v;
        P(int v) { this.v = v; }
        public boolean equals(Object o) { return super.equals(o) || o instanceof P && ((P) o).v == v; }
        public int hashCode() { return super.hashCode() == super.hashCode() ? v : -1; }
      }
      class Q extends P {
        int w;
        Q(int v, int w) { super(v); this.w = w; }
        public boolean equals(Object o) { return super.equals(o) && o instanceof Q && ((Q) o).w == w; }
        public int hashCode() { return 31 * super.hashCode() + w; }
      }
      enum E {
        X, Y;
        public String toString() { return "E." + super.toString().toLowerCase(); }
      }
      class Plain {
        public String toString() { return super.toString().substring(0, 6); }
      }
      public class Main {
        public static void main(String[] args) {
          A c = new C();
          System.out.println(c + " " + c.f() + " " + c.g());
          System.out.println(new B() + " " + new M());
          System.out.println(new P(1).equals(new P(1)) + " " + new P(1).equals(new Q(1, 5)));
          System.out.println(new Q(1, 2).equals(new Q(1, 2)) + " " + new Q(1, 2).equals(new Q(1, 3)));
          System.out.println(new Q(1, 2).equals(new P(1)) + " " + new Q(1, 2).equals(null));
          System.out.println(new P(4).hashCode() + " " + new Q(2, 3).hashCode());
          System.out.println(E.X + " " + E.Y.name() + " " + new Plain());
        }
      }
    `,
  },
  {
    name: "break and continue with labels",
    source: `
      public class Main {
        static int grid(int max) {
          int sum = 0;
          outer:
          for (int i = 0; i < 5; i++) {
            for (int j = 0; j < 5; j++) {
              if (j == 3) continue outer;
              if (i * j > max) break outer;
              sum += i * 10 + j;
            }
            sum += 1000;
          }
          return sum;
        }
        public static void main(String[] args) {
          System.out.println(grid(3) + " " + grid(100));
          a: {
            System.out.println("im Block");
            if (args.length == 0) break a;
            System.out.println("nie");
          }
          int n = 0;
          w: while (true) {
            do {
              n++;
              if (n % 2 == 0) continue w;
              if (n > 6) break w;
            } while (n < 100);
          }
          System.out.println(n);
          int hits = 0;
          d: do {
            hits++;
            for (;;) {
              if (hits < 4) continue d;
              break d;
            }
          } while (hits < 10);
          System.out.println(hits);
          x: y: for (int i = 0; i < 3; i++) {
            for (int j = 0; ; j++) {
              if (j == 2) continue y;
              if (i == 2) break x;
              System.out.print(i + "" + j + " ");
            }
          }
          System.out.println();
          c: if (n > 3) {
            if (n == 7) break c;
            System.out.println("nie");
          }
        }
      }
    `,
  },
  {
    name: "labels across switch",
    source: `
      public class Main {
        public static void main(String[] args) {
          int n = 7;
          s: switch (n) {
            case 7:
              for (int i = 0; i < 9; i++) {
                if (i == 2) break s;
                System.out.print("s" + i);
              }
            default:
              System.out.print("nie");
          }
          System.out.println();
          int[] values = {1, 2, 3, 4, 5};
          e: for (int v : values) {
            switch (v) {
              case 1: continue e;
              case 2: break;
              case 4: break e;
              default: System.out.print("d");
            }
            System.out.print("v" + v);
          }
          System.out.println();
          for (int v : values) {
            switch (v) {
              case 1, 3 -> { continue; }
              case 2 -> { if (v == 2) break; System.out.print("nie"); }
              default -> System.out.print("d");
            }
            System.out.print("v" + v);
          }
          System.out.println();
        }
      }
    `,
  },
  {
    name: "yield in nested switch expressions with both kinds of case",
    source: `
      public class Main {
        enum Day { MO, SA, SO }
        static int points(Day d, int x) {
          return switch (d) {
            case MO:
              int y = x * 2;
              yield y + 1;
            case SA:
            case SO:
              if (x > 3) { yield 100; }
              for (int i = 0; ; i++) {
                if (i * i > x) yield i;
              }
          };
        }
        static String nested(int a, int b) {
          return switch (a) {
            case 1 -> {
              String s = switch (b) {
                case 1 -> "eins";
                case 2 -> { yield "zwei"; }
                default -> "d" + b;
              };
              yield s + "!";
            }
            default -> "a" + a;
          };
        }
        static int statement(int a) {
          switch (a) {
            case 1 -> {
              return switch (a + 1) {
                case 2 -> {
                  try { yield 5; } finally { System.out.print("finally "); }
                }
                default -> 0;
              };
            }
            case 2, 3 -> a += 10;
            default -> { break; }
          }
          return a;
        }
        public static void main(String[] args) {
          int x = 2;
          int r = switch (x) {
            case 2: yield 20;
            default: yield 0;
          };
          System.out.println(r);
          System.out.println(points(Day.MO, 4) + " " + points(Day.SA, 5) + " " + points(Day.SO, 3));
          System.out.println(nested(1, 1) + nested(1, 2) + nested(1, 3) + nested(2, 0));
          System.out.println(statement(1) + " " + statement(3) + " " + statement(9));
          System.out.println(1 + switch (x) { case 1 -> 5; default -> { int t = x * 3; yield t; } } * 2);
        }
      }
    `,
  },
  {
    name: "switch on text, characters and boxed numbers, fall through and result types",
    source: `
      public class Main {
        static String kind(String s) {
          switch (s) {
            case "a": case "b": return "früh";
            case "z": return "spät";
            default: return "mitte";
          }
        }
        static int fall(int n) {
          int r = 0;
          switch (n) {
            case 1: r += 1;
            case 2: r += 10; break;
            default: r += 100;
            case 3: r += 1000;
          }
          return r;
        }
        static char grade(int p) {
          return switch (p / 10) { case 9, 10 -> 'A'; case 8 -> 'B'; default -> 'F'; };
        }
        public static void main(String[] args) {
          System.out.println(kind("a") + kind("b") + kind("z") + kind("m"));
          System.out.println(fall(1) + " " + fall(2) + " " + fall(3) + " " + fall(4));
          System.out.println(grade(95));
          System.out.println(grade(3) + 1);
          Integer boxed = 7;
          switch (boxed) { case 7 -> System.out.println("sieben"); default -> System.out.println("?"); }
          char c = 'x';
          switch (c) { case 'x': System.out.println("X"); break; case 'y': System.out.println("Y"); }
          System.out.println(switch (c) { case 'x' -> 1; default -> 2.5; });
          System.out.println(switch (c) { case 'x' -> 'a'; default -> 'b'; });
          System.out.println(1 + switch (c) { case 'x' -> 'a'; default -> 'b'; });
          Object o = switch (c) { case 'x' -> 5; default -> "t"; };
          System.out.println(o);
          final int K = 3;
          switch (3) { case K: System.out.println("K"); }
        }
      }
    `,
  },
  {
    name: "a switch on null",
    source: `
      public class Main {
        public static void main(String[] args) {
          String s = null;
          switch (s) { case "a": System.out.println("a"); break; default: System.out.println("nie"); }
        }
      }
    `,
    expectException: "NullPointerException",
  },
  {
    name: "text blocks lose the indentation their lines share",
    source: String.raw`
      public class Main {
        static void show(String s) { System.out.println("[" + s + "]" + s.length()); }
        public static void main(String[] args) {
          show("""
              Hallo
                Welt
              """);
          show("""
              weiter rechts
            """);
          show("""   
              ohne

              Umbruch   
              am Ende""");
          show("""
              ein \
              Satz \s
              Tab\tund "Zitat" \""" \u0041\n  x
              """);
          show("""
              """);
        }
      }
    `,
  },
  {
    name: "largest and smallest numbers",
    source: `
      public class Main {
        public static void main(String[] args) {
          System.out.println(-2147483648 + " " + 0xFFFFFFFF + " " + 037777777777 + " " + 0_17 + " " + 0b1_01);
          System.out.println(-9223372036854775808L + " " + 0xFFFFFFFFFFFFFFFFL + " " + 010L + " " + 09.5);
        }
      }
    `,
  },
  {
    name: "escapes in characters and texts",
    source: String.raw`
      public class Main {
        static char zero = '\0', seven = '\07';
        public static void main(String[] args) {
          char[] all = { '\s', '\377', '\101', '\uuu0041', '\u005cn', '\'', '"', '\"', '\\', '\t', '\b', '\f', '\r' };
          for (char c : all) System.out.print((int) c + " ");
          System.out.println('\377' + 1 + zero + seven);
          System.out.println("a\sb\1234\60\u00e4\\u0041".length() + "\101\\u0041\400");
        }
      }
    `,
  },
  {
    name: "methods without a body inherited twice with different return types",
    source: `
      class P { }
      class Q extends P { int q = 7; }
      interface A { P f(); Object g(); }
      interface B { Q f(); String g(); }
      interface C extends A, B { }
      abstract class S { protected abstract Object g(); }
      abstract class T extends S implements B { }
      class D extends T implements C { public Q f() { return new Q(); } public String g() { return "abc"; } }
      public class Main {
        public static void main(String[] args) {
          C c = new D();
          T t = new D();
          A a = c;
          System.out.println(c.f().q + c.g().length() + t.g().length() + " " + a.g());
        }
      }
    `,
  },
  {
    name: "finally that replaces every jump out of its try block",
    source: `
      public class Main {
        static int byReturn() { while (true) { try { break; } finally { return 2; } } }
        static int byContinue() {
          int i = 0;
          while (true) { if (i++ > 2) return i; try { break; } finally { continue; } }
        }
        static int behindLabel() { block: { try { break block; } finally { return 3; } } }
        static int inDo() { do { try { continue; } finally { return 5; } } while (false); }
        static int inSwitch(int n) {
          switch (n) { case 1: try { break; } finally { return 6; } default: return 7; }
        }
        public static void main(String[] args) {
          System.out.println(byReturn() + " " + byContinue() + " " + behindLabel() + " " + inDo() + " " + inSwitch(1));
        }
      }
    `,
  },
  {
    name: "finally with return, break and continue",
    source: `
      public class Main {
        static int log(String s) { System.out.print(s + " "); return s.length(); }
        static int simple() { try { return 1; } finally { log("finally"); } }
        static int value() { int x = 1; try { return x; } finally { x = 9; log("x" + x); } }
        static int replaced() { try { return 1; } finally { return 2; } }
        static int nested() {
          try {
            try { return log("innen"); } finally { log("f1"); }
          } finally {
            log("f2");
          }
        }
        static int loops() {
          int sum = 0;
          for (int i = 0; i < 5; i++) {
            try {
              if (i == 1) continue;
              if (i == 3) break;
              sum += i;
            } finally {
              sum += 100;
              log("i" + i);
            }
          }
          return sum;
        }
        static int cancelledByContinue() {
          for (int i = 0; ; i++) {
            try { return i; } finally { if (i < 3) continue; log("c" + i); }
          }
        }
        static int cancelledByBreak() {
          while (true) {
            try { return 7; } finally { break; }
          }
          return 8;
        }
        static int doUntilReturn() {
          int i = 0;
          do { try { if (i > 2) return i; } finally { i++; log("d" + i); } } while (true);
        }
        static String labels() {
          String s = "";
          outer:
          for (int i = 0; i < 3; i++) {
            try {
              for (int j = 0; j < 3; j++) {
                try {
                  if (j == 1) continue outer;
                  if (i == 2) break outer;
                  s += i + "" + j;
                } finally {
                  s += "a";
                }
              }
            } finally {
              s += "b";
            }
          }
          return s;
        }
        static void withoutValue() { try { return; } finally { log("leer"); } }
        static int tryInFinally() {
          try { log("t"); } finally { try { log("u"); } finally { log("v"); } }
          return 3;
        }
        static int withCatch() {
          try { return log("ok"); } catch (RuntimeException e) { return -1; } finally { log("danach"); }
        }
        static int locals() {
          int r = 0;
          int a = 3;
          try {
            int b = 4;
            try { r = a + b; return r; } finally { int c = 5; r += c; log("r" + r); }
          } finally {
            int d = 6;
            r += d;
            log("r" + r);
          }
        }
        static int inSwitch(int n) {
          switch (n) {
            case 1: try { break; } finally { log("s1"); }
            case 2: return 2;
          }
          return 9;
        }
        public static void main(String[] args) {
          System.out.println(simple());
          System.out.println(value());
          System.out.println(replaced());
          System.out.println(nested());
          System.out.println(loops());
          System.out.println(cancelledByContinue());
          System.out.println(cancelledByBreak());
          System.out.println(doUntilReturn());
          System.out.println(labels());
          withoutValue();
          System.out.println(tryInFinally());
          System.out.println(withCatch());
          System.out.println(locals());
          System.out.println(inSwitch(1) + " " + inSwitch(2));
        }
      }
    `,
  },
  {
    name: "static fields and blocks run in written order when the class is first used",
    source: `
      class Counter {
        static int a = 3;
        static { a = a * 2; b = 7; }
        static int b = a + 1;
        static int c;
        static { c = a + b; if (c > 5) { int t = c; c = t * 10; } }
      }
      class Lazy {
        static { System.out.println("Lazy"); }
        static final int CONSTANT = 5;
        static int value = load();
        static int load() { System.out.println("load"); return 8; }
      }
      class Parent {
        static int p = show("Parent.p");
        static { show("Parent-Block"); }
        static int show(String s) { System.out.println(s); return s.length(); }
      }
      class Kid extends Parent {
        static int k = show("Kid.k");
        static { show("Kid-Block"); }
        Kid() { show("Kid()"); }
        static void hello() { show("hello"); }
      }
      class Never {
        static { System.out.println("nie"); }
        static final String S = "x" + 1;
      }
      enum Color {
        RED(1), BLUE(2);
        static int sum;
        static { for (Color c : values()) sum += c.w; }
        final int w;
        Color(int w) { this.w = w; System.out.println("Color " + w); }
      }
      class Ping { static int x = Pong.y + 1; static int z = 4; }
      class Pong { static int y = Ping.x + 10; static { y += Ping.z; } }
      public class Main {
        static int start = 5;
        static { start += 1; System.out.println("Main-Block " + start); }
        public static void main(String[] args) {
          System.out.println("main " + Counter.a + " " + Counter.b + " " + Counter.c);
          System.out.println(Lazy.CONSTANT);
          System.out.println("vor Lazy");
          System.out.println(Lazy.value);
          System.out.println(Never.S);
          Kid k = null;
          System.out.println("vor Kid");
          Kid.hello();
          new Kid();
          System.out.println(Color.sum + " " + Color.BLUE);
          System.out.println(Ping.x + " " + Pong.y);
        }
      }
    `,
  },
  {
    name: "static blocks run before the arguments of new and after those of a static method",
    source: `
      class T {
        static { System.out.println("T init"); }
        T(int x) { System.out.println("T(" + x + ")"); }
      }
      class U {
        static { System.out.println("U init"); }
        static void m(int x) { System.out.println("U.m" + x); }
      }
      class V {
        static { System.out.println("V init"); }
        static int f;
      }
      class W {
        static { System.out.println("W init"); }
        static int[] a = new int[2];
      }
      public class Main {
        static int arg(int x) { System.out.println("arg" + x); return x; }
        public static void main(String[] args) {
          new T(arg(1));
          U.m(arg(2));
          V.f = arg(3);
          W.a[arg(1)] += arg(4);
          V.f++;
          System.out.println(V.f + " " + W.a[1]);
        }
      }
    `,
  },
  {
    name: "instance blocks and fields run after super and only once with this()",
    source: `
      class A {
        static int nr = 0;
        int id = log("A.id");
        { log("A-Block"); }
        A() { log("A()"); show(); }
        static int log(String s) { nr++; System.out.println(nr + s); return nr; }
        void show() { log("A.show"); }
      }
      class B extends A {
        int x = 7;
        final int k = 3;
        final String t;
        int y;
        { y = x * 2; log("B-Block " + y); }
        int z = y + 1;
        { t = "t" + z; int half = z; z += half; }
        B() { this(5); log("B() " + z); }
        B(int a) { super(); log("B(int) " + a + " " + z + t); }
        void show() { log("B.show " + x + y + z + k + t); }
      }
      class C { int x; { x = 7; } }
      public class Main {
        public static void main(String[] args) {
          new B();
          new B(1);
          System.out.println(new C().x);
        }
      }
    `,
  },
  {
    name: "HashMap finds keys with their own equals and hashCode",
    source: `
      import java.util.HashMap;
      class Key {
        int id;
        String t;
        Key(int id, String t) { this.id = id; this.t = t; }
        public boolean equals(Object o) {
          if (!(o instanceof Key)) return false;
          Key k = (Key) o;
          return k.id == id && k.t.equals(t);
        }
        public int hashCode() { return id % 3; }
      }
      record Pos(int x, int y) { }
      class Same { int v; Same(int v) { this.v = v; } }
      public class Main {
        public static void main(String[] args) {
          HashMap<Key, Integer> m = new HashMap<>();
          for (int i = 0; i < 20; i++) m.put(new Key(i, "k"), i);
          System.out.println(m.put(new Key(4, "k"), 5) + " " + m.get(new Key(4, "k")) + " " + m.get(new Key(4, "x")));
          System.out.println(m.containsKey(new Key(19, "k")) + " " + m.containsKey(new Key(20, "k")));
          System.out.println(m.remove(new Key(7, "k")) + " " + m.remove(new Key(7, "k")) + " " + m.size());
          HashMap<Pos, String> p = new HashMap<>();
          p.put(new Pos(1, 2), "a");
          p.put(new Pos(1, 2), "b");
          p.put(new Pos(2, 1), "c");
          System.out.println(p.get(new Pos(1, 2)) + p.size() + p.getOrDefault(new Pos(9, 9), "-"));
          HashMap<Same, Integer> s = new HashMap<>();
          Same one = new Same(1);
          s.put(one, 1);
          s.put(new Same(1), 2);
          System.out.println(s.size() + " " + s.get(one) + " " + s.get(new Same(1)));
          HashMap<String, Integer> w = new HashMap<>();
          for (String x : "der die das der die der".split(" ")) w.put(x, w.getOrDefault(x, 0) + 1);
          System.out.println(w);
          w.put(null, 7);
          System.out.println(w.get(null) + " " + w.containsKey(null) + " " + w.size());
          HashMap<Integer, String> n = new HashMap<>();
          for (int i = 40; i > 0; i -= 7) n.put(i, "" + i);
          System.out.println(n);
        }
      }
    `,
  },
  {
    name: "lists look for equal objects with the equals method of the wanted object",
    source: `
      import java.util.ArrayList;
      class Item {
        int id;
        Item(int id) { this.id = id; }
        public boolean equals(Object o) {
          System.out.print(id + "? ");
          return o instanceof Item && ((Item) o).id == id;
        }
        public int hashCode() { return id; }
      }
      public class Main {
        public static void main(String[] args) {
          ArrayList<Item> list = new ArrayList<>();
          for (int i = 1; i < 5; i++) list.add(new Item(i));
          System.out.println(list.contains(new Item(3)));
          System.out.println(list.indexOf(new Item(2)) + " " + list.indexOf(new Item(9)));
          System.out.println(list.contains(null));
          list.add(null);
          System.out.println(list.indexOf(null) + " " + list.indexOf(new Item(9)));
          ArrayList<String> a = new ArrayList<>();
          a.add("x");
          a.add("y");
          ArrayList<String> b = new ArrayList<>();
          b.add("x");
          System.out.println(a.equals(b));
          b.add("y");
          System.out.println(a.equals(b) + " " + (a.hashCode() == b.hashCode()));
        }
      }
    `,
  },
  {
    name: "order of evaluation with side effects",
    source: `
      class Box {
        int v;
        static int made = 0;
        static int st = 1;
        Box(int v) { this.v = v; made++; }
        Box self() { System.out.print("s" + v + " "); return this; }
        static int twice(int x) { return x * 2; }
      }
      public class Main {
        static int t(int x) { System.out.print("t" + x + " "); return x; }
        static Box b(int x) { System.out.print("b" + x + " "); return new Box(x); }
        static int[] arr(int[] a) { System.out.print("arr "); return a; }
        public static void main(String[] args) {
          int[] a = {0, 0, 0, 0};
          arr(a)[t(1)] = t(2);
          arr(a)[t(2)] += t(3);
          arr(a)[t(3)]++;
          System.out.println(a[1] + "" + a[2] + "" + a[3]);
          b(1).v = t(4);
          b(2).self().v += t(5);
          System.out.println();
          System.out.println(t(1) + t(2) * t(3) - t(4));
          System.out.println((t(0) == 1 && t(9) == 9) + " " + (t(1) == 1 || t(9) == 9));
          System.out.println((t(0) == 1 & t(9) == 9) + " " + (t(1) == 1 | t(9) == 9));
          int i = 1;
          i = i++ + ++i;
          System.out.println(i);
          int j = 5;
          j += j++ * 2 + j;
          System.out.println(j);
          int k = 0;
          a[k++] = k;
          System.out.println(a[0] + " " + k);
          b(7).st = 3;
          System.out.println(Box.st + " " + b(8).twice(t(4)) + " " + Box.made);
          int q;
          int r = q = t(6);
          System.out.println(q + r);
          System.out.println(t(1) > 0 ? t(2) : t(3));
          String s = "a";
          s += 1 + 2;
          s += 'c' + 1;
          s = 1 + 2 + s + 1 + 2;
          System.out.println(s);
          int big = 10;
          big *= 1.5;
          big -= 0.5;
          System.out.println(big);
          char c = 'a';
          c += 1;
          c++;
          System.out.println(c);
          int m = -7;
          m >>>= 28;
          System.out.println(m);
        }
      }
    `,
  },
  {
    name: "arrays know the type of their elements",
    source: `
      interface I { }
      class A implements I { }
      class B extends A { }
      public class Main {
        static void show(Object o) {
          String s = "";
          if (o instanceof int[]) s += "int[] ";
          if (o instanceof char[]) s += "char[] ";
          if (o instanceof boolean[]) s += "boolean[] ";
          if (o instanceof String[]) s += "String[] ";
          if (o instanceof A[]) s += "A[] ";
          if (o instanceof I[]) s += "I[] ";
          if (o instanceof int[][]) s += "int[][] ";
          if (o instanceof Object[]) s += "Object[] ";
          System.out.println(s);
        }
        public static void main(String[] args) {
          show(new boolean[2]);
          show(new char[2]);
          show(new int[] {1});
          show(new String[1]);
          show(new A[1]);
          show(new B[1]);
          show(new I[0]);
          show(new int[2][2]);
          show(new int[2][]);
          show(new int[2][2][2]);
          show(new Object[0]);
          show(null);
          show("ab".toCharArray());
          show("a b".split(" "));
          Object b = new B[2];
          A[] as = (A[]) b;
          System.out.println(as.length);
          Object grid = new boolean[][] {{true}};
          System.out.println(grid instanceof boolean[][] g && g[0][0]);
        }
      }
    `,
  },
  {
    name: "a cast to an array with another element type",
    source: `
      public class Main {
        public static void main(String[] args) {
          Object o = new boolean[2];
          char[] c = (char[]) o;
          System.out.println(c.length);
        }
      }
    `,
    expectException: "ClassCastException",
  },
  {
    name: "synchronized runs its block, assert does nothing",
    source: `
      public class Main {
        static int f(Object lock) {
          synchronized (lock) {
            int x = 4;
            for (int i = 0; i < 3; i++) {
              if (i == 2) return x + i;
            }
          }
          return 0;
        }
        synchronized int g() { return 3; }
        static Object make() { System.out.println("make"); return "lock"; }
        public static void main(String[] args) {
          synchronized (make()) { System.out.println("im Block"); }
          System.out.println(f("a") + " " + new Main().g());
          a: synchronized (args) {
            if (args.length == 0) break a;
            System.out.println("nie");
          }
          assert args.length > 100 : make();
          System.out.println("Ende");
        }
      }
    `,
  },
  {
    name: "synchronized with null",
    source: `
      public class Main {
        public static void main(String[] args) {
          Object o = null;
          synchronized (o) { System.out.println("nie"); }
        }
      }
    `,
    expectException: "NullPointerException",
  },
  {
    name: "a nested class uses the static fields of the outer class",
    source: `
      public class Main {
        static int s = 5;
        static class Nested {
          int next = Main.s + 1;
          static int t = Main.s * 2;
          int all() { return Main.s + next + t; }
        }
        public static void main(String[] args) {
          System.out.println(new Nested().all());
        }
      }
    `,
  },
  {
    name: "enums and records with static members and their own constructors",
    source: `
      enum Op {
        PLUS("+"), TIMES("*");
        private final String sign;
        private static int calls;
        Op(String sign) { this.sign = sign; }
        int run(int a, int b) {
          calls++;
          return switch (this) { case PLUS -> a + b; case TIMES -> a * b; };
        }
        static int calls() { return calls; }
        static Op of(String s) {
          for (Op o : values()) if (o.sign.equals(s)) return o;
          return null;
        }
      }
      record Fraction(int z, int n) {
        static int count = 0;
        static final Fraction ONE = new Fraction(1, 1);
        Fraction {
          if (n < 0) { z = -z; n = -n; }
          count++;
        }
        Fraction(int z) { this(z, 1); }
        Fraction times(Fraction o) { return new Fraction(z * o.z, n * o.n()); }
      }
      public class Main {
        static final Op START = Op.of("*");
        static final int N = Op.values().length;
        public static void main(String[] args) {
          System.out.println(START + " " + N + " " + START.run(3, 4) + " " + Op.PLUS.run(3, 4) + " " + Op.calls());
          System.out.println(Op.valueOf("PLUS").ordinal() + " " + (Op.of("-") == null));
          Fraction f = new Fraction(1, -2);
          System.out.println(f + " " + f.times(new Fraction(3)));
          System.out.println(Fraction.ONE.equals(new Fraction(1)) + " " + Fraction.count);
          System.out.println(f.hashCode() == new Fraction(-1, 2).hashCode());
        }
      }
    `,
  },
  {
    name: "a toString method that returns null and a record with null",
    source: `
      class N { public String toString() { return null; } }
      record E(String s, Object o) { }
      public class Main {
        public static void main(String[] args) {
          System.out.println("" + new N());
          System.out.println(new N());
          E e = new E(null, null);
          System.out.println(e + " " + e.hashCode() + " " + e.equals(new E(null, null)));
        }
      }
    `,
  },
  {
    name: "fields of interfaces are constants of the interface and everything below it",
    source: `
      interface I { int X = 5; default int f() { return X; } }
      class A implements I { int y = 99; int g() { return X + y; } }
      interface Sub extends I { default int h() { return X + 1; } }
      class B extends A implements Sub { }
      interface Limits { int MAX = 10, MIN = -MAX; String NAME = "Grenze"; int[] STEPS = {1, 2, 3}; }
      class P { private int X = 7; }
      class C extends P implements I { int g() { return X; } }
      enum E implements Limits { ONE; int max() { return MAX; } }
      public class Main implements Limits {
        public static void main(String[] args) {
          System.out.println(new A().f() + " " + new A().g() + " " + new B().h() + " " + new C().g() + " " + E.ONE.max());
          System.out.println(I.X + " " + A.X + " " + B.X + " " + Sub.X + " " + new B().X);
          System.out.println(Limits.NAME + MIN + MAX + Main.MAX);
          STEPS[0] = 9;
          for (int s : Limits.STEPS) System.out.println(s);
          switch (10) {
            case MAX -> System.out.println("max");
            default -> System.out.println("?");
          }
        }
      }
    `,
  },
  {
    name: "a class initializes its interfaces with default methods",
    source: `
      class Log { static int n(String s) { System.out.println("init " + s); return s.length(); } }
      interface Greeter {
        static String PREFIX = makePrefix();
        static String makePrefix() { System.out.println("init"); return "Hallo "; }
        default String greet(String n) { return PREFIX + n; }
      }
      class Student implements Greeter { }
      interface Base { int B = Log.n("Base"); default int b() { return B; } }
      interface OnlyFields extends Base { int O = Log.n("OnlyFields"); }
      interface Second extends Base { int S = Log.n("Second"); default int s() { return S; } }
      class Parent { static int p = Log.n("Parent"); }
      class Impl extends Parent implements OnlyFields, Second { static int i = Log.n("Impl"); }
      class Early { static final String TEXT = new Late().text(); }
      class Late extends Early implements Texts { }
      interface Texts { String T = String.valueOf(Log.n("Texts")); default String text() { return T; } }
      public class Main implements Greeter {
        public static void main(String[] args) {
          System.out.println("main");
          System.out.println(new Student().greet("Welt"));
          System.out.println(new Main().greet("Main"));
          Impl impl = new Impl();
          System.out.println(impl.b() + impl.s());
          System.out.println(OnlyFields.O);
          System.out.println(Late.TEXT);
        }
      }
    `,
  },
  {
    name: "private methods and static methods of interfaces are not inherited",
    source: `
      class Base {
        private void log(int x) { System.out.println("Base:int:" + x); }
        private String same() { return "Base"; }
        void callBase() { log(5); System.out.println(same()); }
      }
      class Sub extends Base {
        void log(double x) { System.out.println("Sub:double:" + x); }
        String same() { return "Sub"; }
        void test() { log(5); System.out.println(same()); }
      }
      interface I {
        static String make(int x) { return "I:" + x; }
        private String hidden(int x) { return "hidden" + x; }
        default String shown() { return hidden(1) + make(2); }
      }
      class A implements I {
        String make(double x) { return "A:" + x; }
        String hidden(double x) { return "A" + x; }
        void test() { System.out.println(make(5) + hidden(6) + shown() + I.make(7)); }
      }
      class Safe {
        private Safe(int x) { System.out.println("private " + x); }
        Safe(double x) { System.out.println("double " + x); }
        private int open(int x) { return 1; }
        int open(double x) { return 2; }
      }
      public class Main {
        static class Inner { private int v = 3; private int twice() { return v * 2; } private Inner() { } }
        public static void main(String[] args) {
          new Sub().test();
          new Sub().callBase();
          new A().test();
          System.out.println(new Safe(1).open(1));
          Inner inner = new Inner();
          System.out.println(inner.v + inner.twice());
        }
      }
    `,
  },
  {
    name: "Object methods redeclared in an interface or next to an overload",
    source: `
      interface I { String toString(); boolean equals(Object o); int hashCode(); }
      class A implements I { String name() { return toString(); } }
      class B implements I {
        public String toString() { return "B"; }
        public boolean equals(Object o) { return true; }
        public int hashCode() { return 7; }
      }
      class SuperA extends A { public String toString() { return super.toString() == null ? "null" : "SuperA"; } }
      abstract class Shape { public abstract String toString(); }
      class Circle extends Shape { public String toString() { return "Circle"; } }
      class Point {
        int x;
        Point(int x) { this.x = x; }
        boolean equals(Point p) { return p.x == x; }
      }
      public class Main {
        static void show(I x) {
          System.out.println((x.toString() != null) + " " + x.equals(x) + " " + x.equals("x") + " " + (x.hashCode() == x.hashCode()));
        }
        public static void main(String[] args) {
          show(new A());
          show(new B());
          I a = new A();
          System.out.println(a.toString().startsWith("A@") + " " + new A().name().startsWith("A@"));
          I b = new B();
          System.out.println(b + b.toString() + b.hashCode() + new SuperA());
          Shape s = new Circle();
          System.out.println(s.toString());
          Point p = new Point(1);
          Object o = new Point(1);
          System.out.println(p.equals(new Point(1)) + " " + p.equals(o) + " " + p.equals("x"));
        }
      }
    `,
  },
  {
    name: "an enum without constants",
    source: `
      enum Empty { }
      enum AlsoEmpty { ; static int count() { return values().length; } }
      public class Main {
        public static void main(String[] args) {
          System.out.println(Empty.values().length + AlsoEmpty.count());
          for (Empty e : Empty.values()) System.out.println(e);
          Empty none = null;
          System.out.println(none == null);
        }
      }
    `,
  },
  {
    name: "an enum without constants nobody uses",
    source: `
      enum Empty { }
      public class Main { public static void main(String[] args) { System.out.println("ok"); } }
    `,
  },
  {
    name: "type arguments of superclasses and interfaces",
    source: `
      interface Box<T> { T get(); void put(T x); default T first() { return get(); } }
      interface Mid<S> extends Box<S> { default S again() { return first(); } }
      class WordBox implements Box<String> {
        String v = "hi";
        public String get() { return v; }
        public void put(String x) { v = x; }
        String up() { return Box.super.first().toUpperCase() + first().length() + this.first().length(); }
      }
      class MidBox implements Mid<String> {
        public String get() { return "mid"; }
        public void put(String x) { }
        int size() { return again().length(); }
      }
      class Cell<T> {
        T value;
        Cell(T value) { this.value = value; }
        T get() { return value; }
        void set(T x) { value = x; }
        String kind(Object o) { return "obj"; }
        String kind(String s) { return "str"; }
      }
      class TextCell extends Cell<String> {
        TextCell() { super("cell"); }
        void set(String x) { super.set(x + "!"); }
        String up() { return super.get().toUpperCase() + get().length() + value.length() + super.value.length(); }
        String kinds() { return kind(get()) + kind(value) + kind(super.get()); }
      }
      class Two<A, B> { A a; B b; A one() { return a; } B two() { return b; } }
      class Swapped<B> extends Two<B, String> { String up() { return two().toUpperCase() + b.length(); } }
      class Stored { public void put(Integer x) { System.out.println("stored " + x); } }
      interface Sink<T> { void put(T x); }
      class IntSink extends Stored implements Sink<Integer> { }
      class RawBox implements Box {
        Object v;
        public Object get() { return v; }
        public void put(Object x) { v = x; }
      }
      public class Main {
        public static void main(String[] args) {
          WordBox w = new WordBox();
          System.out.println(w.up() + w.first().length() + new MidBox().size() + new MidBox().again().length());
          Box<String> box = w;
          box.put("neu");
          System.out.println(box.first().length() + w.up());
          TextCell t = new TextCell();
          System.out.println(t.up() + t.kinds() + t.get().length() + t.value.length() + t.kind(t.get()));
          Cell<String> c = t;
          c.set("x");
          System.out.println(c.get().length());
          Swapped<Integer> s = new Swapped<Integer>();
          s.a = 4;
          s.b = "vier";
          System.out.println(s.up() + (s.one() + 1) + s.two().length());
          Sink<Integer> sink = new IntSink();
          sink.put(3);
          Box raw = new RawBox();
          raw.put("roh");
          System.out.println(raw.first() + "" + raw.get());
        }
      }
    `,
  },
  {
    name: "a division by a binary zero in a class nobody uses",
    source: `
      class Dead { static final int X = 1 / 0b0; static final int Y = 1 / 0B0_0; }
      public class Main { public static void main(String[] args) { System.out.println("ok"); } }
    `,
  },
  {
    name: "escapes next to quotation marks in text blocks",
    source: String.raw`
      public class Main {
        static void show(String s) { System.out.println("[" + s + "]" + s.length()); }
        public static void main(String[] args) {
          show("""
              ""\n"
              """);
          show("""
              ""\""
              """);
          show("""
              "\"""
              """);
          show("""
              ""\t"" \"""a""\"""");
          show("""
              \""" ""\
              "x"" \\""");
        }
      }
    `,
  },
  {
    name: "a switch with char and int as a value and as an argument",
    source: `
      public class Main {
        static final int LETTER = 60 + 5;
        static void show(char c) { System.out.println("char " + c); }
        static void show(int i) { System.out.println("int " + i); }
        public static void main(String[] args) {
          for (int x = 1; x <= 2; x++) {
            var octal = switch (x) { case 1 -> 'a'; default -> 0177777; };
            System.out.println(octal == 'a' ? "" + octal : "" + (int) octal);
            var tooLarge = switch (x) { case 1 -> 'a'; default -> 0200000; };
            System.out.println(tooLarge);
            var hex = switch (x) { case 1 -> 'a'; default -> 0x4_1; };
            System.out.println(hex);
            var negative = switch (x) { case 1 -> 'a'; default -> -1; };
            System.out.println(negative);
            var constant = switch (x) { case 1 -> 'a'; default -> LETTER; };
            System.out.println(constant);
            System.out.println(switch (x) { case 1 -> 'a'; default -> 65; });
            System.out.println(switch (x) { case 1 -> 'a'; default -> 0; });
            System.out.println((switch (x) { case 1: yield 'a'; default: yield 65; }));
            System.out.println("" + switch (x) { case 1 -> 'a'; default -> 65; });
            show(switch (x) { case 1 -> 'a'; default -> 65; });
            show(switch (x) { case 1 -> 'a'; default -> 'b'; });
            char c = switch (x) { case 1 -> 'a'; default -> 65; };
            show(c);
          }
        }
      }
    `,
  },
  {
    name: "a conditional expression with char, int, Integer, null and text",
    source: `
      public class Main {
        static void show(Object o) { System.out.println(o instanceof Integer ? "Integer " + o : "Object " + o); }
        public static void main(String[] args) {
          final int letter = 'A';
          int number = 65;
          Integer object = 7;
          for (int i = 0; i < 2; i++) {
            boolean b = i == 0;
            System.out.println(b ? 'z' : 65);
            System.out.println(b ? 0x41 : 'z');
            System.out.println(b ? 'z' : letter + 1);
            System.out.println(b ? 'z' : number);
            System.out.println(b ? 'z' : -1);
            System.out.println(b ? 'z' : 65536);
            System.out.println(b ? 'z' : object);
            System.out.println(b ? 5 : null);
            System.out.println(b ? "text" : 5);
            show(b ? 5 : null);
            show(b ? 5 : "text");
          }
        }
      }
    `,
  },
  {
    name: "assignments to variables in parentheses",
    source: `
      public class Main {
        static int calls = 0;
        int field = 1;
        static int next() { return calls++; }
        public static void main(String[] args) {
          int x = 1;
          (x) = 2;
          (x)++;
          --((x));
          int[] a = {10, 20};
          (a[0]) += 5;
          (a[next()])++;
          (calls) *= 3;
          Main m = new Main();
          (m.field) = 4;
          ((m).field)--;
          String s = "a";
          (s) += "b";
          char c = 'a';
          (c)++;
          Integer w = 5;
          (w) = 6;
          int sum = (x) = 7;
          System.out.println(x + " " + a[0] + " " + calls + " " + m.field + s + c + w + sum + (x)++ + ++(x));
        }
      }
    `,
  },
  {
    name: "classes nobody uses with a negative or huge array",
    source: `
      class Negative { static int[] a = new int[0x80000000]; }
      class Octal { static int[] a = new int[037777777777]; }
      class Binary { static int[][] a = new int[2][0b11111111111111111111111111111111]; }
      class Huge { static long[] a = new long[2000000000]; }
      class Product { static int[][] a = new int[100000][100000]; }
      class Nested { static int[][] a = {new int[0xFFFFFFFF]}; }
      public class Main { public static void main(String[] args) { System.out.println("ok"); } }
    `,
  },
  {
    name: "enums whose constructor changes another object",
    source: `
      enum Dead {
        A;
        int x;
        static Dead boom() { System.out.println("boom"); return null; }
        Dead() { boom().x = 1; }
      }
      class Item { int v; }
      enum Shared {
        A, B;
        int own;
        Shared() { (this.own) = 3; }
      }
      public class Main {
        public static void main(String[] args) { System.out.println("ok " + Shared.B.own); }
      }
    `,
  },
  {
    name: "loops with several labels",
    source: `
      public class Main {
        static int f(int x) { a: b: do { if (x++ < 3) continue b; if (x == 9) break a; return x; } while (true); return -1; }
        static int g(int x) { a: b: while (true) { if (x++ < 3) continue b; return x; } }
        static int h(int x) { a: b: do { if (x > 0) { return 1; } return 2; } while (x > 10); }
        public static void main(String[] args) { System.out.println(f(0) + " " + g(0) + " " + h(0)); }
      }
    `,
  },
  {
    name: "Interface.super.toString() without an own declaration",
    source: `
      interface I { default int f() { return 1; } }
      class A implements I { public String toString() { return I.super.toString().startsWith("A@") + "" + I.super.f(); } }
      public class Main { public static void main(String[] args) { System.out.println(new A()); } }
    `,
  },
  {
    name: "constants of classes and lines further down",
    source: `
      class A {
        static String condition = "" + (true ? 'a' : B.Y);
        static String result = "" + switch (1) { case 1 -> 'a'; default -> B.Y; };
        static int byCase = switch (1) { case B.Y - 64 -> 1; default -> 2; };
        static String block;
        static { switch (B.Y) { case Main.LETTER: block = "" + (true ? 'b' : C.Z); break; default: block = "other"; } }
      }
      enum E {
        ONE(true ? 'c' : B.Y);
        final String text;
        E(Object o) { text = "Object " + o; }
        E(char c) { text = "char " + c; }
        E(int i) { text = "int " + i; }
      }
      class B { static final int Y = C.Z + 1; }
      class C { static final int Z = (int) (D.HALF * 128L); }
      class D { static final double HALF = 0.5; static final long BIG = 1L << 33; static final String NAME = "d" + 1 + 'x' + true + 2L; }
      public class Main {
        String condition = "" + (true ? 'd' : LETTER);
        int byCase = switch (65) { case LETTER -> 1; default -> 2; };
        static final int LETTER = 'A';
        public static void main(String[] args) {
          System.out.println(A.condition + A.result + A.byCase + A.block + E.ONE.text);
          System.out.println(new Main().condition + new Main().byCase);
          switch ("d1xtrue2") { case D.NAME: System.out.println("name"); break; default: System.out.println("other"); }
          switch (2) { case (int) (D.BIG >> 32): System.out.println("long"); break; default: System.out.println("other"); }
        }
      }
    `,
  },
  {
    name: "final fields that name each other",
    source: `
      class A { static final int X = B.Y; static final String S = "a" + B.T; }
      class B { static final int Y = A.X; static final String T = A.S + "b"; static final int LAST = B.LAST + 1; }
      class C { static final int V = D.W + 1; }
      class D { static final int W = C.V + 1; }
      public class Main {
        public static void main(String[] args) {
          final int z = A.X;
          System.out.println(z + A.S + B.T + B.LAST);
          System.out.println(D.W + " " + C.V);
          System.out.println(false ? 'a' : A.X);
        }
      }
    `,
  },
  {
    name: "classes nobody uses with more objects than there is memory for",
    source: `
      class Rows { static int[][] a = new int[500000][1]; }
      class EmptyRows { static int[][] a = new int[1000000][0]; }
      class Long { static double[] a = new double[1000000], b = new double[1000000], c = new double[1000000], d = new double[1000000],
        e = new double[1000000], f = new double[1000000], g = new double[1000000], h = new double[1000000], i = new double[1000000]; }
      enum Many { ONE; double[] a = new double[1000000], b = new double[1000000], c = new double[1000000], d = new double[1000000],
        e = new double[1000000], f = new double[1000000], g = new double[1000000], h = new double[1000000], i = new double[1000000]; }
      public class Main { public static void main(String[] args) { System.out.println("ok"); } }
    `,
  },
  {
    name: "super.toString() of an enum and of its interface",
    source: `
      interface I { }
      enum E implements I {
        A;
        public String toString() { return super.toString() + "|" + E.super.toString() + "|" + I.super.toString().startsWith("E@"); }
      }
      enum Plain { B; String f() { return super.toString() + toString(); } }
      public class Main { public static void main(String[] args) { System.out.println(E.A + " " + Plain.B.f()); } }
    `,
  },
  {
    name: "a cast from Object to a number",
    source: `
      class Box<T> { T v; Box(T v) { this.v = v; } int number() { return (int) (Object) v + 1; } }
      public class Main {
        public static void main(String[] args) {
          Object o = 5;
          int x = (int) o;
          x += (int) o;
          System.out.println(x + (int) (o) * 2 + " " + new Box<Integer>(7).number());
          Object[] all = {1, 2, 3};
          int sum = 0;
          for (Object one : all) sum += (int) one;
          System.out.println(sum);
        }
      }
    `,
  },
  {
    name: "equal constant texts are one object",
    source: `
      class Names { static final String A = "a", AB = A + "b"; }
      public class Main {
        public static void main(String[] args) {
          final String local = "a";
          String variable = "a";
          System.out.println(("ab" == "a" + "b") + " " + ("ab" == Names.AB) + " " + ("ab" == local + 'b') + " " + ("ab" == variable + "b"));
          switch (1) { case (("a" + 1) == "a1" ? 1 : 2): System.out.println("same"); break; default: System.out.println("different"); }
        }
      }
    `,
  },
  {
    name: "fields that are set or read before their start value where Java allows it",
    source: `
      class A {
        static { x = 5; }
        static int x;
        static int early = A.late + 1;
        static int late = 7;
        static int read() { return late; }
        static int viaMethod = read();
        int a = this.b + 1;
        int b = 3;
        static int own = (own = 4) + 1;
      }
      enum E {
        ONE, TWO;
        static final int START = 10;
        static int count = START;
        final int number = START + ordinal();
        E() { int n = START; }
        int next() { return ++count; }
      }
      public class Main {
        public static void main(String[] args) {
          System.out.println(A.x + " " + A.early + " " + A.viaMethod + " " + new A().a + " " + A.own + " " + E.TWO.number + " " + E.ONE.next());
        }
      }
    `,
  },
  {
    name: "constants made with a division behind case, in a superclass constructor and without initializing their class",
    source: `
      class K {
        static { System.out.println("K is initialized"); }
        static final int TWO = 2, HALF = 10 / TWO, REST = 10 % (1 + 2), LETTER = 206 / 'g';
        static final double ENDLESS = 1.0 / 0;
        static final String TEXT = "a" + 1.5;
      }
      class Early { Early() { System.out.println(value()); } int value() { return 0; } }
      class Late extends Early { final int x = 10 / (1 + 1); int value() { return x; } }
      public class Main {
        static String find(int n) {
          switch (n) {
            case K.HALF: return "half";
            case K.REST: return "rest";
            case K.LETTER: return "letter";
            case 10 / -2: return "negative";
            default: return "none";
          }
        }
        public static void main(String[] args) {
          System.out.println(find(5) + " " + find(1) + " " + find(2) + " " + find(-5) + " " + find(0));
          switch ("a1.5") { case K.TEXT: System.out.println("found"); break; default: System.out.println("not found"); }
          System.out.println(K.ENDLESS + " " + (("a" + 1.5) == K.TEXT) + " " + ("a1.5" == K.TEXT));
          new Late();
          System.out.println(new K() != null);
        }
      }
    `,
  },
  {
    name: "a positive and a negative zero as constants",
    source: `
      public class Main {
        static final double NEGATIVE = -0.0;
        public static void main(String[] args) {
          double positive = 0.0;
          double negative = -0.0;
          System.out.println(positive + " " + negative + " " + -positive + " " + 1 / NEGATIVE + " " + 1 / positive + " " + (positive == negative));
        }
      }
    `,
  },
  {
    name: "== between objects of different types",
    source: `
      interface Named { }
      class Animal { }
      class Dog extends Animal implements Named { }
      class Box<T> { T v; Box(T v) { this.v = v; } boolean holds(T other) { return v == other; } boolean isText(Object o) { return o == v; } }
      public class Main {
        public static void main(String[] args) {
          Dog dog = new Dog();
          Animal animal = dog;
          Named named = dog;
          Object object = dog;
          Integer five = 5;
          Object number = five;
          int[] numbers = {1};
          Object array = numbers;
          System.out.println((dog == animal) + " " + (named == animal) + " " + (object == named) + " " + (five == number) + " " + (array == numbers));
          System.out.println((null == dog) + " " + (dog != null) + " " + (null == null) + " " + new Box<>(dog).holds(dog) + " " + new Box<Animal>(dog).isText(animal));
        }
      }
    `,
  },
  {
    name: "qualified names of enum constants behind case",
    source: `
      enum Color { RED, BLUE; }
      public class Main {
        static int number(Color c) { return switch (c) { case Color.RED -> 1; case (Color.BLUE) -> 2; }; }
        static int mixed(Color c) { return switch (c) { case RED -> 1; case Color.BLUE -> 2; }; }
        static void old(Color c) { switch (c) { case Color.BLUE: System.out.println("blue"); break; case RED: System.out.println("red"); } }
        public static void main(String[] args) {
          for (Color c : Color.values()) { System.out.println(number(c) + " " + mixed(c)); old(c); }
        }
      }
    `,
  },
  {
    name: "enum constants made of other constants of the enum",
    source: `
      enum Step {
        FIRST(null), SECOND(FIRST), THIRD(Step.SECOND);
        final Step before;
        Step(Step before) { this.before = before; }
      }
      public class Main { public static void main(String[] args) { for (Step s : Step.values()) System.out.println(s + " " + s.before); } }
    `,
  },
  {
    name: "System.in next to an own class InputStream",
    source: `
      import java.util.Scanner;
      class InputStream { int x = 5; }
      public class Main {
        public static void main(String[] args) {
          Scanner in = new Scanner(System.in);
          java.io.InputStream source = System.in;
          Object object = System.in;
          System.out.println(new InputStream().x + " " + (in != null) + " " + (source == System.in) + " " + (object instanceof InputStream));
        }
      }
    `,
  },
  {
    name: "a cast from a text to a number",
    source: `public class Main { public static void main(String[] args) { Object o = "5"; System.out.println((int) o); } }`,
    expectException: "ClassCastException",
  },
  {
    name: "a cast from null to a number",
    source: `public class Main { public static void main(String[] args) { Object o = null; System.out.println((int) o); } }`,
    expectException: "NullPointerException",
  },
  {
    name: "the values of a switch keep their objects in brackets, in a switch and as arguments",
    source: `
      class Box { Integer value; Box(Integer value) { this.value = value; } }
      public class Main {
        static Integer missing;
        static Integer fromField = (switch (0) { case 0 -> missing; default -> 1; });
        static void same(Integer a, Integer b) { System.out.println(a == b); }
        static void show(Object o) { System.out.println(o); }
        static void wrapped(Integer i) { System.out.println(i); }
        static Integer give(Integer n) { return (switch (0) { case 0 -> n; default -> 1; }); }
        public static void main(String[] args) {
          int zero = args.length;
          Integer big = 200;
          same(big, switch (zero) { case 0 -> big; default -> 1; });
          Integer inBrackets = (switch (zero) { case 0 -> big; default -> 1; });
          System.out.println(big == inBrackets);
          Integer none = null;
          show(switch (zero) { case 0 -> none; default -> 1; });
          wrapped((switch (zero) { case 0 -> none; default -> 1; }));
          show(give(null) + " " + fromField);
          Integer nested = switch (zero) { case 0 -> switch (zero) { case 0 -> none; default -> 2; }; default -> 1; };
          show(nested);
          System.out.println(switch (zero) { case 0 -> switch (zero) { case 0 -> none; default -> 1; }; default -> "a"; });
          show(new Box(switch (zero) { case 0 -> none; default -> 1; }).value);
        }
      }
    `,
  },
  {
    name: "the values of c ? a : b and switch go to an interface that only each of them has",
    source: `
      interface I { }
      interface J { default String j() { return "J"; } }
      class A implements I, J { }
      class B implements I, J { }
      public class Main {
        static void f(J j) { System.out.println(j == null ? "none" : j.j()); }
        static J give(boolean isA) { return isA ? new A() : new B(); }
        public static void main(String[] args) {
          int zero = args.length;
          f(switch (zero) { case 0 -> new A(); default -> new B(); });
          f(zero == 0 ? new A() : new B());
          f((zero == 0 ? null : (zero == 1 ? new A() : new B())));
          f(give(true));
          J j = switch (zero) { case 0 -> zero == 0 ? new A() : new B(); default -> new B(); };
          J[] all = {zero == 0 ? new A() : new B(), (zero == 1 ? new A() : new B())};
          System.out.println(j.j() + all[1].j() + ((zero == 0 ? new A() : "a") instanceof A));
          Integer number = zero == 0 ? null : 5;
          Object text = zero == 0 ? "a" : 5;
          System.out.println(number + " " + text + String.format("%s", switch (zero) { case 0 -> number; default -> 1; }));
        }
      }
    `,
  },
  {
    name: "null in c ? 1 : null for an int",
    source: `public class Main { public static void main(String[] args) { int i = args.length > 0 ? 1 : null; } }`,
    expectException: "NullPointerException",
  },
  {
    name: "casts between arrays of classes and interfaces",
    source: `
      interface I { }
      interface J { }
      class C { }
      class D extends C implements I { }
      public class Main {
        public static void main(String[] args) {
          C[] c = new D[1];
          I[] i = (I[]) c;
          D[] d = (D[]) c;
          Object[] all = d;
          C[][] grid = new D[2][2];
          I[][] other = (I[][]) grid;
          System.out.println((i == c) + " " + (all == d) + " " + other.length + " " + (c instanceof I[]) + " " + (new C[0] instanceof I[]));
          J[] j = (J[]) c;
        }
      }
    `,
    expectException: "ClassCastException",
  },
  {
    name: "the constant attribute of an object while its superclass still runs",
    source: `
      class Base { Base() { show(); } void show() { } }
      class Child extends Base {
        final int number = 5;
        final String text = "a" + number;
        final long wide = 7;
        int other = 9;
        Child next;
        void show() { System.out.println(number + " " + this.number + " " + text + " " + ((Child) this).wide + " " + other); }
      }
      public class Main {
        public static void main(String[] args) {
          Child child = new Child();
          child.show();
          System.out.println(child.number + child.wide);
          System.out.println(child.next.number);
        }
      }
    `,
    expectException: "NullPointerException",
  },
  {
    name: "constructors, records and enums that use everything Java allows",
    source: `
      class Base { final int a; Base(int a) { this.a = a; } }
      class Child extends Base {
        static final int START = 3;
        static int twice(int n) { return 2 * n; }
        final int b;
        Child() { this(START); }
        Child(int n) { super(twice(n) + Child.START); b = this.a + 1; }
        Child(Child other) { super(other.b); { b = 0; } }
      }
      record Range(int from, int to) {
        static int made = 0;
        Range { made++; }
        Range(int to) { this(0, to); }
        public int from() { return from + 100; }
        int width() { return to - from; }
      }
      record Pair(String left, int right) { public Pair(String left, int right) { this.left = left + "!"; this.right = right; } }
      enum Level {
        LOW(1), HIGH;
        private final int value;
        private Level(int value) { this.value = value; }
        Level() { this(9); }
        static String name(int i) { return values()[i].name(); }
        int value() { return value; }
      }
      public class Main {
        public static void main(String[] args) {
          Child child = new Child();
          System.out.println(child.a + " " + child.b + " " + new Child(child).a);
          System.out.println(new Range(4) + " " + new Range(1, 3).from() + " " + new Range(1, 3).width() + " " + Range.made + " " + new Pair("a", 1));
          System.out.println(Level.LOW.value() + " " + Level.HIGH.value() + " " + Level.name(1));
          char c = 'a';
          switch (c) { case 98: System.out.println("b"); break; case 97: System.out.println("a"); }
          System.out.println(switch (c) { case 97, 'b' -> "a or b"; default -> "other"; });
        }
      }
    `,
  },
  {
    name: "class names in the text of objects and arrays without toString()",
    source: `
      class Top { }
      class Outer { static class Deep { } }
      public class Main {
        static class Inner { }
        enum Color { RED }
        static void show(Object o) {
          String text = "" + o;
          String same = o.toString() + String.valueOf(o);
          System.out.println(text.substring(0, text.indexOf("@")) + " " + same.startsWith(text));
        }
        public static void main(String[] args) {
          show(new Top()); show(new Inner()); show(new Outer.Deep());
          show(new int[1]); show(new long[1]); show(new double[1]); show(new boolean[1]); show(new char[1]);
          show(new String[1]); show(new int[1][1]); show(new Inner[1]); show(new Top[1][1]); show(new Color[1]); show(new Integer[1]);
          java.util.ArrayList<Inner> list = new java.util.ArrayList<>();
          list.add(new Inner());
          String text = list.toString();
          System.out.println(text.substring(0, text.indexOf("@")));
        }
      }
    `,
  },
  {
    name: "a class inside a generic class hides the type parameter of the same name",
    source: `
      class T { static int number = 1; static class Sub { int w = 5; } }
      class Outer { static class E { int q = 7; } }
      class Bin<E> {
        Outer.E x = new Outer.E();
        int f() { return x.q; }
        boolean isOuterT(Object o) { return o instanceof Outer.E; }
      }
      class Shelf<K> {
        static class K { static class Part { int v = 4; } }
        K.Part sub = new K.Part();
      }
      class Box<M> {
        static class M { static int number = 2; int x = 3; }
        M content = new M();
        int sum() { M m = new M(); return m.x + content.x + M.number; }
      }
      class Bag<S> {
        S content;
        Bag(S content) { this.content = content; }
        T.Sub sub = new T.Sub();
        int read() { int S = T.number; return S + sub.w; }
        boolean isT(Object o) { return o instanceof T; }
      }
      public class Main {
        public static void main(String[] args) {
          Bag<T> bag = new Bag<>(new T());
          Bin<String> bin = new Bin<>();
          System.out.println(bin.f() + " " + bin.isOuterT(bin.x) + " " + new Shelf<String>().sub.v);
          System.out.println(new Box<String>().sum() + " " + bag.read() + " " + bag.isT(bag.content) + " " + bag.isT(bag));
        }
      }
    `,
  },
  {
    name: "c ? a : b and switch keep the types behind the names of their classes",
    source: `
      import java.util.ArrayList;
      import java.util.HashMap;
      class Box<T> { T value; Box(T value) { this.value = value; } T get() { return value; } }
      class Dog extends Box<String> { Dog() { super("dog"); } }
      class Cat extends Box<String> { Cat() { super("cat"); } }
      interface Source<T> { T next(); }
      class One implements Source<String> { public String next() { return "one"; } }
      class Two implements Source<String> { public String next() { return "two"; } }
      public class Main {
        public static void main(String[] args) {
          boolean first = args.length == 0;
          ArrayList<String> list = new ArrayList<>();
          list.add("hi");
          var a = first ? list : null;
          var b = switch (args.length) { case 0 -> list; default -> null; };
          String text = a.get(0) + b.get(0).length();
          String direct = (first ? (first ? list : null) : null).get(0);
          HashMap<String, Integer> ages = new HashMap<>();
          ages.put("Ada", 36);
          var c = first ? ages : null;
          int age = c.get("Ada");
          String pet = (first ? new Dog() : new Cat()).get();
          var d = first ? new Cat() : new Dog();
          String other = d.value;
          var e = first ? new One() : new Two();
          String next = e.next();
          System.out.println(text + direct + age + pet + other + next);
        }
      }
    `,
  },
  {
    name: "constants that are no enum constants behind case",
    source: `
      enum E { A, B; static final String S = "hello"; static final int X = 1; }
      public class Main {
        static int text(String t) { return switch (t) { case E.S -> 1; case "S" -> 2; default -> 3; }; }
        public static void main(String[] args) {
          System.out.println(text("S") + " " + text("hello") + " " + text("A"));
          switch (args.length) { case E.X: System.out.println("one"); break; case 0: System.out.println("zero"); }
        }
      }
    `,
  },
  {
    name: "super of an interface in a record and final attributes set as (this).x",
    source: `
      interface Named { }
      interface Rank { default int rank() { return 1; } }
      interface High extends Rank { default int rank() { return Rank.super.rank() + 1; } }
      record R(int x) implements Named, High {
        public String toString() { return "R" + (Named.super.hashCode() == Named.super.hashCode()) + High.super.rank(); }
      }
      class A { final int x; final int y; { (this).y = 6; } A(int x) { ((this).x) = x; } }
      public class Main {
        public static void main(String[] args) {
          System.out.println(new R(1) + " " + new A(5).x + new A(5).y);
        }
      }
    `,
  },
  {
    name: "c ? a : b and switch with different type arguments",
    source: `
      import java.util.ArrayList;
      interface Named { default String named() { return "named"; } }
      class Animal { int legs = 4; String sound() { return "?"; } }
      class Hen extends Animal implements Named { String sound() { return "gack"; } }
      class Cow extends Animal implements Named { String sound() { return "muh"; } }
      class Box<T> { T value; Box(T value) { this.value = value; } T get() { return value; } void set(T value) { this.value = value; } }
      class Pen<T extends Animal> { T animal; Pen(T animal) { this.animal = animal; } T get() { return animal; } }
      class Dog extends Box<String> { Dog() { super("dog"); } }
      class Cat extends Box<Integer> { Cat() { super(42); } }
      interface Source<T> { T next(); }
      class One implements Source<String> { public String next() { return "one"; } }
      class Two implements Source<Integer> { public Integer next() { return 2; } }
      interface Same<T> { }
      class Red implements Same<Red> { }
      class Blue implements Same<Blue> { }
      public class Main {
        static String show(String s) { return "S:" + s; }
        static String show(Integer i) { return "I:" + i; }
        static String show(Object o) { return "O:" + o; }
        static String kind(Named n) { return "Named"; }
        static String kind(Object o) { return "Object"; }
        public static void main(String[] args) {
          boolean first = args.length > 0;
          var a = first ? new Dog() : new Cat();
          System.out.println(show(a.get()) + show(a.value));
          var b = switch (args.length) { case 1 -> new One(); case 2 -> null; default -> new Two(); };
          System.out.println(show(b.next()));
          var c = first ? new Box<String>("x") : new Box<Integer>(7);
          Object value = c.get();
          System.out.println(show(c.get()) + (c.get() instanceof Integer) + (c.value == value) + (Integer) c.get());
          c.set(null);
          c.value = null;
          System.out.println(show(c.get()));
          var d = first ? new Box<Hen>(new Hen()) : new Box<Cow>(new Cow());
          Animal animal = d.get();
          var other = d.get();
          other = new Cow();
          System.out.println(d.get().sound() + d.value.legs + animal.sound() + other.named() + kind(d.get()) + kind(other));
          Box<String> text = new Box<String>("t");
          Box raw = text;
          System.out.println(show((first ? raw : text).get()) + show((first ? text : raw).get()));
          var e = first ? new Box<Box<String>>(text) : new Box<Box<Integer>>(new Box<Integer>(1));
          System.out.println(show(e.get().get()));
          ArrayList<Box<String>> texts = new ArrayList<Box<String>>();
          ArrayList<Box<Integer>> numbers = new ArrayList<Box<Integer>>();
          numbers.add(new Box<Integer>(5));
          var f = first ? texts : first ? null : numbers;
          System.out.println(show(f.get(0).get()) + f.size());
          var g = first ? new Hen() : new Cow();
          g = new Hen();
          System.out.println(g.sound() + g.named() + kind(g));
          Same<?> h = first ? new Red() : new Blue();
          var i = first ? new Red() : new Blue();
          System.out.println(h != i);
          var j = first ? new Pen<Hen>(new Hen()) : new Pen<Cow>(new Cow());
          System.out.println(j.get().named() + j.animal.sound() + kind(j.get()));
          var k = first ? new Box<String>("x") : new Box<Integer>(7);
          k.value += "!";
          System.out.println(show(k.value));
          Integer wrapped = 1000;
          var l = first ? null : first ? wrapped : wrapped;
          var m = first ? wrapped : l;
          System.out.println((l == wrapped) + " " + (m == null) + " " + (m == l) + show(m));
        }
      }
    `,
  },
  {
    name: "c ? a : b and switch with arrays of different types",
    source: `
      interface Named { }
      class Animal { String sound() { return "?"; } }
      class Hen extends Animal implements Named { String sound() { return "gack"; } }
      class Cow extends Animal implements Named { String sound() { return "muh"; } }
      public class Main {
        static String kind(Animal[] a) { return "Animal[]"; }
        static String kind(Object[] o) { return "Object[]"; }
        static String kind(Object o) { return "Object"; }
        static Named[] named(boolean first) { return first ? new Hen[] { new Hen() } : new Cow[2]; }
        public static void main(String[] args) {
          boolean first = args.length > 0;
          Hen[] hens = { new Hen() };
          Cow[] cows = { new Cow(), new Cow() };
          var a = first ? hens : cows;
          Animal[] b = switch (args.length) { case 1 -> hens; case 2 -> null; default -> cows; };
          System.out.println(a[0].sound() + a.length + b[1].sound() + kind(a) + named(first).length);
          for (var animal : first ? hens : cows) System.out.print(animal.sound());
          String[] texts = { "x" };
          Integer[] numbers = { 1, 2, 3 };
          var c = first ? texts : numbers;
          System.out.println(c[0] + "" + c.length + kind(c));
          int[][] table = { { 1, 2 } };
          String[][] words = { { "a" } };
          var d = first ? words : table;
          System.out.println(d.length + kind(d) + kind(d[0]) + kind(first ? words : new Integer[][] { { 1 } }));
          int[] plain = { 1 };
          var e = first ? texts : plain;
          System.out.println(kind(e) + (e instanceof int[]));
          for (int row[] : table) System.out.println(row.length);
        }
      }
    `,
  },
  ...(
    [
      ["an Integer in a String[]", "String[] texts = { \"a\" }; Object[] all = texts; all[0] = \"b\"; all[0] = null; System.out.println(texts[0]); all[0] = 4;"],
      ["an A in a B[]", "A a = new A(); A[] all = new B[2]; all[1] = new B(); System.out.println(all[1] != null); all[0] = a;"],
      ["an Object[] in a String[][]", "Object[][] all = new String[1][1]; all[0] = new String[3]; System.out.println(all[0].length); all[0] = new Object[1];"],
      ["a text added to the Integer of an Object[]", "Object[] all = new Integer[] { 1 }; System.out.println(all[0]); all[0] += \"x\";"],
      ["a value of c ? a : b in the wrong array", "var all = args.length > 0 ? new String[1] : new Integer[1]; all[0] = 3; System.out.println(all[0]); all[0] = \"x\";"],
    ] as const
  ).map(([name, statements]) => ({
    name: `ArrayStoreException: ${name}`,
    source: `class A { } class B extends A { } public class Main { public static void main(String[] args) { ${statements} } }`,
    expectException: "ArrayStoreException",
  })),
  {
    name: "values that are a class and an interface at once",
    source: `
      interface Named {
        int TAG = 42;
        String call(String text);
        default String only(int number) { return "Named:" + number; }
        Object exact();
      }
      interface Loud { String exact(); default String loud() { return "!"; } }
      interface Source<T> { T get(); }
      class Animal {
        int age = 3;
        static final int LEGS = 4;
        public String call(Object value) { return "Animal:" + value; }
        String only(String text) { return "Animal:" + text; }
        String sound() { return "..."; }
      }
      class Hen extends Animal implements Named, Loud, Source<Hen> {
        public String call(String text) { return "Hen:" + text; }
        public String exact() { return "hen"; }
        public Hen get() { return this; }
        String sound() { return "cluck"; }
      }
      class Cow extends Animal implements Named, Loud, Source<Cow> {
        public String call(String text) { return "Cow:" + text; }
        public String exact() { return "cows"; }
        public Cow get() { return this; }
        String sound() { return "moo"; }
      }
      class Calf extends Cow { }
      class Fish extends Animal { }
      class Box<T> { T value; Box(T value) { this.value = value; } }
      public class Main {
        static String kind(Animal a) { return "Animal"; }
        static String kind(Object o) { return "Object"; }
        static String name(Named n) { return "Named"; }
        static String name(Object o) { return "Object"; }
        static Animal animal(boolean first) { var x = first ? new Hen() : new Cow(); return x; }
        static Named named(boolean first) { return first ? new Hen() : new Cow(); }
        public static void main(String[] args) {
          boolean first = args.length > 0;
          var x = first ? new Hen() : new Cow();
          System.out.println(x.call("hi") + x.call(3) + x.call(null) + x.only(5) + x.only("a"));
          System.out.println(x.TAG + x.LEGS + x.age);
          x.age += 2;
          x.age++;
          System.out.println("" + x.age + x.exact() + x.exact().length() + x.loud() + x.sound());
          System.out.println(x.get().call("deep") + x.get().TAG + x.get().sound());
          System.out.println((x instanceof Hen) + " " + (x instanceof Named) + (x instanceof Cow c ? c.sound() : "-") + (x instanceof Fish));
          Named n = x;
          Animal a = x;
          System.out.println((x == n) + " " + (a == x) + (x == new Fish()) + (new Hen() == x) + ((Named) x).TAG + ((Animal) x).sound() + ((Cow) x).sound());
          System.out.println(kind(x) + name(x) + animal(first).sound() + named(first).TAG);
          var y = first ? new Hen() : args.length > 5 ? x : new Calf();
          System.out.println(y.call("nested") + y.TAG + (first ? new Hen() : new Cow()).call("direct"));
          y = new Hen();
          y = x;
          var z = first ? x : new Fish();
          System.out.println(z.call("z") + z.sound() + (first ? null : (Fish) z).sound());
          var box = first ? new Box<Hen>(new Hen()) : new Box<Cow>(new Cow());
          System.out.println(box.value.call("box") + box.value.TAG + box.value.age);

          var all = first ? new Hen[] { new Hen() } : new Cow[] { new Cow() };
          System.out.println(all[0].call("array") + all[0].TAG + all[0].sound());
          for (var one : all) System.out.println(one.call("each") + one.TAG);
          for (Named one : all) System.out.println(one.call("each"));
          Named[] names = all;
          var table = first ? new Hen[][] { { new Hen() } } : new Cow[][] { { new Cow() } };
          Animal[][] animals = table;
          System.out.println(names[0].TAG + animals[0][0].sound() + table[0][0].call("table"));
          for (var row : table) for (var one : row) System.out.println(one.TAG + one.sound());
          Object[] arrays = { new Animal[1], new Named[1], new Loud[1], new Hen[1], new Object[1], all, new Animal[1][1], new Named[1][1], table };
          for (Object o : arrays) {
            System.out.print((o instanceof Animal[]) + " " + (o instanceof Named[]) + " " + (o instanceof Loud[]) + " ");
            System.out.println((o instanceof Animal[][]) + " " + (o instanceof Named[][]) + " " + (o instanceof Cow[]));
          }
        }
      }
    `,
  },
  ...(
    [
      ["an A[] as an I[]", "I[] wrong = (I[]) (Object) new A[1];"],
      ["an I[] as a J[]", "J[] wrong = (J[]) (Object) new I[1];"],
      ["an A[][] as an I[][]", "I[][] wrong = (I[][]) (Object) new A[1][1];"],
      ["one class as the other", "var x = args.length > 0 ? new B() : new C(); B wrong = (B) x;"],
    ] as const
  ).map(([name, statements]) => ({
    name: `ClassCastException next to values that are an A, an I and a J: ${name}`,
    source: `interface I { } interface J { } class A { } class B extends A implements I, J { } class C extends A implements I, J { } public class Main { public static void main(String[] args) { var all = args.length > 0 ? new B[1] : new C[1]; var table = args.length > 0 ? new B[1][1] : new C[1][1]; System.out.println(all.length + table.length); ${statements} } }`,
    expectException: "ClassCastException",
  })),
  {
    name: "a wrong index goes before a wrong value for the array",
    source: `public class Main { public static void main(String[] args) { Object[] all = new String[1]; all[1] = 4; } }`,
    expectException: "ArrayIndexOutOfBoundsException",
  },
];


const LANGUAGE_COMPILE_ERROR_CASES: readonly (readonly [name: string, declarations: string, statements: string])[] = [
  ["an int that is too large", "", "long x = 3000000000;"],
  ["an int that is too large behind a minus sign in parentheses", "", "int x = -(2147483648);"],
  ["a hexadecimal int that is too large", "", "int x = 0x100000000;"],
  ["a long that is too large", "", "long x = 9223372036854775808L;"],
  ["a decimal digit in an octal number", "", "int x = 09;"],
  ["an underscore at the end of a number", "", "int x = 1_;"],
  ["a double that is too large", "", "double x = 1e400;"],
  ["a double that is too small", "", "double x = 1e-400;"],
  ["two characters in a char", "", String.raw`char c = 'ab';`],
  ["no character in a char", "", String.raw`char c = '';`],
  ["an escape and a character in a char", "", String.raw`char c = '\nn';`],
  ["an unknown escape in a char", "", String.raw`char c = '\q';`],
  ["too large an octal escape", "", String.raw`char c = '\400';`],
  ["a decimal escape", "", String.raw`char c = '\8';`],
  ["a character outside of char", "", String.raw`char c = '😀';`],
  ["a char that is not closed", "", String.raw`char c = 'a;`],
  ["an incomplete unicode escape", "", String.raw`char c = '\u004';`],
  ["a line break as unicode escape", "", String.raw`char c = '\u000a';`],
  ["a quotation mark as unicode escape", "", String.raw`char c = '\u0027';`],
  ["an unknown escape in a text", "", String.raw`String s = "C:\Programme";`],
  ["a blank behind the backslash that joins two lines", "", 'String s = """\n    a\\ \n    b""";'],
  ["an unknown escape in a text block", "", String.raw`String s = """
    a\q
    """;`],
  ["a default method next to one without a body", "interface A { default int f() { return 1; } } interface B { int f(); } interface C extends A, B { }", ""],
  ["methods without a body whose return types do not fit", "interface A { int f(); } interface B { String f(); } interface C extends A, B { }", ""],
  ["no return behind a break that finally replaces only sometimes", "class A { static int f(int n) { while (true) { try { break; } finally { if (n > 0) return 1; } } } }", "A.f(1);"],
  ["an unknown label", "", "for (;;) { break aussen; }"],
  ["continue with the label of a block", "", "a: { while (true) { continue a; } }"],
  ["a label outside of its statement", "", "a: { } while (true) { break a; }"],
  ["return out of a switch expression", "", "int x = switch (args.length) { case 0: return; default: yield 1; };"],
  ["break out of a switch expression", "", "while (true) { int x = switch (args.length) { case 0: break; default: yield 1; }; }"],
  ["yield outside of a switch expression", "", "yield 5;"],
  ["a switch expression without default", "", "int x = switch (args.length) { case 0 -> 1; };"],
  ["a switch expression with a case without value", "", "int x = switch (args.length) { case 0 -> { } default -> 1; };"],
  ["a class without a method of its interface", "interface I { int f(); } class A implements I { }", ""],
  ["a class without an abstract method of its superclass", "abstract class A { abstract int f(); } class B extends A { }", ""],
  ["two default methods without an own one", "interface I { default int f() { return 1; } } interface J { default int f() { return 2; } } class A implements I, J { }", ""],
  ["a method without body", "class A { int f(); }", ""],
  ["new with an abstract class", "abstract class A { }", "new A();"],
  ["new with an interface", "interface I { }", "new I();"],
  ["Interface.super for an interface that is not implemented directly", "interface I { default int f() { return 1; } } class A implements I { } class B extends A { int g() { return I.super.f(); } }", ""],
  ["Interface.super for a method without body", "interface I { int f(); } class A implements I { public int f() { return I.super.f(); } }", ""],
  ["an unknown type of a field", "class A { Gibtsnicht g; }", ""],
  ["an unknown type of a parameter", "class A { void f(Gibtsnicht g) { } }", ""],
  ["an unknown return type", "class A { Gibtsnicht f() { return null; } }", ""],
  ["an endless loop left without a value", "class A { int f() { for (;;) { break; } } }", ""],
  ["a static method of an interface called on a class", "interface I { static int make(int x) { return x; } } class A implements I { }", "A.make(1);"],
  ["a static method of an interface called on an object", "interface I { static int make(int x) { return x; } } class A implements I { }", "new A().make(1);"],
  ["a static method of an interface called on a variable of its type", "interface I { static int make(int x) { return x; } } class A implements I { }", "I i = new A(); i.make(1);"],
  ["a static method of a super interface called without its name", "interface I { static int make(int x) { return x; } } interface J extends I { default int f() { return make(1); } }", ""],
  ["a private method of another class", "class A { private int f() { return 1; } }", "new A().f();"],
  ["an inherited private method", "class A { private int f() { return 1; } } class B extends A { int g() { return f(); } }", ""],
  ["a private field of another class", "class A { private int x; }", "System.out.println(new A().x);"],
  ["a component of a record as a field", "record P(int x) { }", "System.out.println(new P(1).x);"],
  ["a private constructor of another class", "class A { private A() { } }", "new A();"],
  ["the same constant in two interfaces", "interface I { int X = 1; } interface J { int X = 2; } class A implements I, J { int f() { return X; } }", ""],
  ["a new value for a constant of an interface", "interface I { int X = 1; } class A implements I { static { X = 2; } }", ""],
  ["a constant of an interface without a value", "interface I { int X; }", ""],
  ["a raw interface with a narrower parameter", "interface Box<T> { void put(T x); } class BadBox implements Box { public void put(int x) { } }", ""],
  ["a raw interface with a private method", "interface Box<T> { void put(T x); } class BadBox implements Box { private void put(Object x) { } }", ""],
  ["a raw interface with String instead of Object", "interface Box<T> { void put(T x); } class BadBox implements Box { public void put(String x) { } }", ""],
  ["a wrong value for a type argument", "class C<T> { C(T v) { } }", 'new C<Integer>("x");'],
  ["Interface.super next to a more specific interface", "interface I { default int f() { return 1; } } interface J extends I { } class A implements I, J { int g() { return I.super.f(); } }", ""],
  ["two default methods in an interface", "interface I { default int f() { return 1; } } interface J { default int f() { return 2; } } interface K extends I, J { }", ""],
  ["an overriding method with another return type", "class A { int f() { return 1; } } class B extends A { double f() { return 2; } }", ""],
  ["an inherited method with another return type", "interface I { double f(); } class A { public int f() { return 1; } } class B extends A implements I { }", ""],
  ["a static method in place of an instance method", "class A { int f() { return 1; } } class B extends A { static int f() { return 2; } }", ""],
  ["an instance method in place of a static method", "class A { static int f() { return 1; } } class B extends A { int f() { return 2; } }", ""],
  ["an inherited static method in place of an instance method", "interface I { default int f() { return 1; } } class A { public static int f() { return 2; } } class B extends A implements I { }", ""],
  ["an overridden final method", "class A { final int f() { return 1; } } class B extends A { int f() { return 2; } }", ""],
  ["a method of an interface without public", "interface I { int f(); } class A implements I { int f() { return 1; } }", ""],
  ["toString without public", "class A { String toString() { return null; } }", ""],
  ["toString with another return type", "class A { public int toString() { return 1; } }", ""],
  ["toString as a default method", 'interface I { default String toString() { return "I"; } }', ""],
  ["an abstract toString without an implementation", "abstract class A { public abstract String toString(); } class B extends A { }", ""],
  ["a missing constructor with super", "class A { A(int x) { } } class B extends A { }", ""],
  ["a constructor without super", "class A { A(int x) { } } class B extends A { B() { int y = 1; } }", ""],
  ["a private constructor of the superclass", "class A { private A() { } } class B extends A { }", ""],
  ["interfaces that extend each other", "interface I extends J { } interface J extends I { } class A implements I { }", ""],
  ["an interface behind extends", "interface I { } class A extends I { }", ""],
  ["a class behind implements", "class A { } class B implements A { }", ""],
  ["a type argument outside of its bound", "interface I { } class C<T extends I> { } class X { }", "C<X> c = null;"],
  ["a class name as a value", "", "System.out.println(Character);"],
  ["an assignment to the length of an array", "", "int[] a = {1}; a.length = 5;"],
  ["a larger length of an array", "", "int[] a = {1}; a.length++;"],
  ["an assignment to a constant of Java", "", "Math.PI = 3.0;"],
  ["an assignment to a call", "class A { static int f() { return 1; } }", "A.f() = 2;"],
  ["an assignment to a number", "", "5 = 2;"],
  ["an assignment to a sum", "", "int x = 1; x + 1 = 2;"],
  ["an assignment behind a condition without parentheses", "", "int x = 1; int y = 2; int z = x > 0 ? x : y = 3;"],
  ["an assignment to an assignment", "", "int x = 1; (x = 2) = 3;"],
  ["++ behind ++", "", "int x = 1; x++++;"],
  ["++ in front of a call", "class A { static int f() { return 1; } }", "++A.f();"],
  ["an assignment to a constant in parentheses", "", "final int x = 1; (x) = 2;"],
  ["an assignment to this", "class A { void f() { this = null; } }", ""],
  ["a value as a statement", "", "int x = 1; x;"],
  ["a value in parentheses as a statement", "", "int x = 1; (x++);"],
  ["a value in the head of a loop", "", "for (int i = 0; i < 3; i + 1) { }"],
  ["a value as a case of a switch without result", "", "switch (args.length) { case 0 -> 5; default -> { } }"],
  ["a variable behind case", "", "int x = 1; switch (args.length) { case x: }"],
  ["a long shifted by a long behind case", "", "switch (0) { case (-1L >>> 60L) == 15 ? 0 : 1: }"],
  ["a call behind case", "", 'switch ("a") { case "a".trim(): }'],
  ["super as a value", "class A { Object f() { return super; } }", ""],
  ["instanceof with a class that cannot fit", "class A { }", 'System.out.println(new A() instanceof String);'],
  ["an int from a switch as a char argument", "class A { static void f(char c) { } }", "A.f(switch (args.length) { case 0 -> 'a'; default -> 65; });"],
  ["continue with the outer one of two labels", "class A { static int f(int x) { a: b: do { if (x > 0) continue a; return 1; } while (x > 10); } }", ""],
  ["break with the outer one of two labels", "class A { static int f(int x) { a: b: while (true) { if (x > 0) break a; } } }", ""],
  ["break in a switch with the outer one of two labels", "class A { static int f(int x) { a: b: switch (x) { case 1: break a; default: return 1; } } }", ""],
  ["Interface.super.toString() declared without a body", "interface I { String toString(); } class A implements I { public String toString() { return I.super.toString(); } }", ""],
  ["Interface.super.equals() declared in a super interface", "interface I { boolean equals(Object o); } interface J extends I { } class A implements J { boolean f() { return J.super.equals(null); } }", ""],
  ["a constant made of itself", "", "} static final int X = X; static void f() { final int y = X;"],
  ["a constant made of itself behind case", "class A { static final int X = B.Y; } class B { static final int Y = A.X; }", "switch (1) { case A.X: break; }"],
  ["a start value that reads a field further down", "class A { static int a = b + 1; static int b = 1; }", ""],
  ["a block that reads a field further down", "class A { { int x = b; } int b = 1; }", ""],
  ["a start value that changes a field further down", "class A { static int a = b++; static int b = 1; }", ""],
  ["an enum constant made of a field further down", "enum E { ONE(START); static final int START = 1; E(int i) { } }", ""],
  ["the constructor of an enum that counts", "enum E { ONE; static int count = 0; E() { count++; } }", ""],
  ["the constructor of an enum that reads a constant of it", "enum E { ONE, TWO; E() { Object o = E.ONE; } }", ""],
  ["a start value in an enum that reads a static field", "enum E { ONE; static int[] all = {1}; int[] own = all; }", ""],
  ["a final field of another object in a constructor", "class A { final int x; A() { x = 1; } A(A other) { this.x = 1; other.x = 2; } }", ""],
  ["++ on a final field of another object in a constructor", "class A { final int x; A() { x = 1; } A(A other) { this.x = 1; other.x++; } }", ""],
  ["a final field with the name of the class in a static block", "class A { static final int X; static { A.X = 5; } }", ""],
  ["an Integer += a double", "", "Integer w = 5; w += 1.5;"],
  ["an Integer += a long", "", "Integer w = 5; w += 1L;"],
  ["an Integer in an array -= a double", "", "Integer[] a = {5}; a[0] -= 1.9;"],
  ["== between an object and a text", "class A { }", 'System.out.println(new A() == "a");'],
  ["== between constants of two enums", "enum E { A } enum F { A }", "System.out.println(E.A == F.A);"],
  ["a call behind case of an enum", "enum E { A, B; static E get() { return A; } }", "E e = E.A; switch (e) { case E.get(): }"],
  ["a static field behind case of an enum", "enum E { A, B; static final E X = A; }", "E e = E.A; switch (e) { case E.X: }"],
  ["a static field without the enum behind case", "enum E { A, B; static final E X = A; }", "E e = E.A; switch (e) { case X: }"],
  ["a constant of another enum behind case", "enum E { A, B } enum F { A }", "E e = E.A; switch (e) { case F.A: }"],
  ["the constructor of an enum that reads a static field as this.x", "enum E { ONE; static int x = 5; int y; E() { y = this.x; } }", ""],
  ["the constructor of an enum that reads a static field of an object", "enum E { ONE; static int x = 5; int y; E() { E e = this; y = e.x; } }", ""],
  ["the constructor of an enum that changes a static field as this.x", "enum E { ONE; static int x = 5; E() { this.x = 1; } }", ""],
  ["an enum constant made of itself", "enum E { ONE(ONE); E(E other) { } }", ""],
  ["an enum constant made of itself with the name of the enum", "enum E { ONE(E.ONE); E(E other) { } }", ""],
  ["an enum constant made of a later one", "enum E { ONE(TWO), TWO(null); E(E other) { } }", ""],
  ["+= on a final field without a value", "class A { final int x; A() { x += 5; } }", ""],
  ["++ on a final field without a value", "class A { final int x; A() { x++; } }", ""],
  ["-- in front of a final field that has its value", "class A { static final int x; static { x = 1; --x; } }", ""],
  ["a field of an own class InputStream in System.in", "class InputStream { int x = 5; }", "System.out.println(System.in.x);"],
  ["System.in as an own class InputStream", "class InputStream { int x = 5; }", "InputStream s = System.in;"],
  ["a Scanner for an own class InputStream", "class InputStream { int x = 5; }", "Object s = new java.util.Scanner(new InputStream());"],
  ["return in the short constructor of a record", "record P(int x) { P { if (x < 0) return; } }", ""],
  ["a switch with null in a method for int", "class A { static void f(int i) { } }", "A.f(switch (1) { case 1 -> 1; default -> null; });"],
  ["a switch with null for an int", "", "int i = switch (1) { case 1 -> 1; default -> null; };"],
  ["c ? a : b with a value that does not fit", "interface I { } class A implements I { } class B { }", "I i = args.length == 0 ? new A() : new B();"],
  ["a cast between arrays of unrelated classes", "class C { } class D { }", "C[] c = null; D[] d = (D[]) c;"],
  ["a cast from an array of a final class to an array of an interface", "interface I { } final class F { }", "F[] f = null; I[] i = (I[]) f;"],
  ["a cast between arrays of numbers", "", "int[] a = null; long[] b = (long[]) a;"],
  ["a cast from an array of int to an array of Integer", "", "int[] a = null; Integer[] b = (Integer[]) a;"],
  ["a cast from an interface to an array", "interface I { } class C { }", "I i = null; C[] c = (C[]) i;"],
  ["a cast from a record to an interface it does not have", "interface I { } record R(int x) { }", "R r = null; I i = (I) r;"],
  ["a cast from an interface to an enum without it", "interface I { } enum E { A }", "I i = null; E e = (E) i;"],
  ["a cast from a String to an own interface", "interface I { }", 'I i = (I) "a";'],
  ["a cast from an own interface to Integer", "interface I { }", "I i = null; Integer n = (Integer) i;"],
  ...[
    "Object f() { return new T(); }",
    "int f() { return T.number; }",
    "int f() { return T.count(); }",
    "int x = T.count();",
    "static int f() { return T.count(); }",
    "static int x = T.number;",
    "static Object f() { return new T.In(); }",
    "static T.In in;",
    "static class Inner { T.In in; int f() { return T.count(); } }",
    "class Inner extends T { }",
    "static class Inner extends T { }",
  ].map((member) => [`a type parameter as a class: ${member}`, `class T { static int number; static int count() { return 1; } static class In { } } class Box<T> { ${member} }`, ""] as const),
  ...[
    "T.Sub x;",
    "Object f() { return new T.Sub(); }",
    "boolean f(Object o) { return o instanceof T.Sub; }",
    "Object f(Object o) { return (T.Sub) o; }",
    "int f() { return T.Sub.k; }",
    "class Inner extends T.Sub { }",
    "class Inner implements T.I { }",
  ].map((member) => [`a class inside a type parameter: ${member}`, `class T { static class Sub { static int k; } interface I { } } class Box<T> { ${member} }`, ""] as const),
  ["a class inside a type parameter as a superclass", "class T { static class Sub { } } class Box<T> extends T.Sub { }", ""],
  ["a type parameter as a superclass", "class T { } class Box<T> extends T { }", ""],
  ["a type parameter as an interface of a class", "interface T { } class Box<T> implements T { }", ""],
  ["a type parameter as an interface of an interface", "interface T { } interface Box<T> extends T { }", ""],
  ["a type parameter as an interface of a record", "interface T { } record Box<T>(int x) implements T { }", ""],
  ["a type parameter as an enum", "enum T { A } class Box<T> { Object f() { return T.A; } }", ""],
  ["a constant of an enum class and the same text behind case", 'enum E { A; static final String S = "hello"; }', 'switch ("") { case E.S: case "hello": }'],
  ["a constant of an enum class and the same number behind case", "enum E { A; static final int X = 1; }", "switch (1) { case E.X -> { } case 1 -> { } }"],
  ["R.super.toString() in a record", "record R(int x) { public String toString() { return R.super.toString(); } }", ""],
  ["R.super.hashCode() in a record", "record R(int x) { public int hashCode() { return R.super.hashCode(); } }", ""],
  ["R.super.equals() in a record", "record R(int x) { boolean same() { return R.super.equals(null); } }", ""],
  ["super in an interface", "interface I { default String f() { return super.toString(); } }", ""],
  ["the own name before super in an interface", "interface I { default String f() { return I.super.toString(); } }", ""],
  ["instanceof between a Double and an own interface", "interface I { }", "Double d = null; System.out.println(d instanceof I);"],
  ["a cast from a Long to an own interface", "interface I { }", "Long l = null; I i = (I) l;"],
  ["a cast from an array of Double to an array of an own interface", "interface I { }", "Double[] d = null; I[] i = (I[]) d;"],
  ["== between a Double and an own interface", "interface I { }", "Double d = null; I i = null; System.out.println(d == i);"],
  ["a parameter that gets the value meant for a final field", "class A { final int x; A(int x) { x = 1; } }", ""],
  ["a variable that gets the value meant for a static final field", "class A { static final int X; static { int X; X = 5; } }", ""],
  ["a value for a box that holds a String or an Integer", "class Box<T> { T value; T[] all; Box(T value) { this.value = value; } T get() { return value; } void set(T value) { } }", 'var x = args.length > 0 ? new Box<String>("a") : new Box<Integer>(1); x.set("a");'],
  ["a value for an attribute that is a String or an Integer", "class Box<T> { T value; T[] all; Box(T value) { this.value = value; } T get() { return value; } void set(T value) { } }", 'var x = args.length > 0 ? new Box<String>("a") : new Box<Integer>(1); x.value = "a";'],
  ["a box that holds a String or an Integer as Box<String>", "class Box<T> { T value; T[] all; Box(T value) { this.value = value; } T get() { return value; } void set(T value) { } }", 'var x = args.length > 0 ? new Box<String>("a") : new Box<Integer>(1); Box<String> y = x;'],
  ["a String from a box that holds a String or an Integer", "class Box<T> { T value; T[] all; Box(T value) { this.value = value; } T get() { return value; } void set(T value) { } }", 'var x = args.length > 0 ? new Box<String>("a") : new Box<Integer>(1); String y = x.get();'],
  ["a value for the box in a box of which nobody knows what it holds", "class Box<T> { T value; T[] all; Box(T value) { this.value = value; } T get() { return value; } void set(T value) { } }", 'Box<Box<String>> a = null; Box<Box<Integer>> b = null; var x = switch (args.length) { case 0 -> a; default -> b; }; x.get().set("a");'],
  ["a value of an unrelated attribute from subclasses of different boxes", "class Box<T> { T value; T[] all; Box(T value) { this.value = value; } T get() { return value; } void set(T value) { } } class A { int a; } class B { int b; } class Dog extends Box<A> { Dog() { super(null); } } class Cat extends Box<B> { Cat() { super(null); } }", "var x = args.length > 0 ? new Dog() : new Cat(); A y = x.get();"],
  ["an A for a variable that is a B or a C", "class A { } class B extends A { } class C extends A { }", "var x = args.length > 0 ? new B[1] : new C[1]; B[] y = x;"],
  ["a superclass without the interface for a variable that has both", "interface I { } class A { } class B extends A implements I { } class C extends A implements I { }", "var x = args.length > 0 ? new B() : new C(); x = new A();"],
  ...(
    [
      ["an A[] for a variable that has arrays of both", "var x = args.length > 0 ? new B[1] : new C[1]; x = new A[] { new A() };"],
      ["an A[][] for a variable that has arrays of both", "var x = args.length > 0 ? new B[1][1] : new C[1][1]; x = new A[1][1];"],
      ["an A[] in an array of arrays of both", "var x = args.length > 0 ? new B[1][1] : new C[1][1]; x[0] = new A[1];"],
      ["an attribute that both have", "var x = args.length > 0 ? new B() : new C(); System.out.println(x.SIZE);"],
      ["a static method of the interface", "var x = args.length > 0 ? new B() : new C(); x.make();"],
      ["a call that fits a method of both", "var x = args.length > 0 ? new B() : new C(); x.pick(null);"],
      ["the less exact result of the class", "var x = args.length > 0 ? new B() : new C(); String s = x.code();"],
      ["a final class without the interface", "var x = args.length > 0 ? new B() : new C(); System.out.println((E) x);"],
      ["a comparison with a final class without the interface", "var x = args.length > 0 ? new B() : new C(); System.out.println(x == new E());"],
      ["another type argument of the interface", "var x = args.length > 0 ? new B() : new C(); Source<String> s = x;"],
      ["a String from an interface with another type argument", "var x = args.length > 0 ? new B() : new D(); var y = args.length > 0 ? x : new C(); y.get().length();"],
    ] as const
  ).map(([name, statements]): readonly [string, string, string] => [
    `${name}, for a value that is an A and an I`,
    'interface I { int SIZE = 1; static void make() { } default void pick(Integer n) { } String code(); } interface Source<T> { T get(); } class A { int SIZE = 2; void pick(String s) { } public Object code() { return ""; } } class B extends A implements I, Source<String> { public String get() { return ""; } public String code() { return ""; } } class C extends A implements I, Source<Integer> { public Integer get() { return 1; } public String code() { return ""; } } class D extends A implements I, Source<String> { public String get() { return ""; } public String code() { return ""; } } final class E extends A { }',
    statements,
  ]),
  ...(
    [
      ["attribute", "B b, C c", "(b == null ? c : b).secret = 2;"],
      ["method", "B b, C c", "(b == null ? c : b).hide();"],
      ["attribute through a type parameter", "T t", "t.secret = 2;"],
    ] as const
  ).map(([name, param, statement]): readonly [string, string, string] => [
    `a private ${name} of the class A within the same class, for a value that is more than an A`,
    `class Outer { interface I { } static class A { private int secret; private void hide() { } } static class B extends A implements I { } static class C extends A implements I { } static class Use<T extends A> { void run(${param}) { ${statement} } } }`,
    "",
  ]),
  ["a Box<String>[] from arrays of different boxes", "class Box<T> { }", "Box<String>[] a = null; Box<Integer>[] b = null; var x = args.length > 0 ? a : b; Box<String>[] y = x;"],
  ["the length of an int[] or a String[]", "", "var x = args.length > 0 ? new int[1] : new String[1]; System.out.println(x.length);"],
  ["var with brackets behind the name", "", "var x[] = new int[2];"],
  ["var with brackets in front of the name", "", "var[] x = new int[2];"],
  ["var with a list of values", "", "var x = {1, 2};"],
  ["two variables with var", "", 'var a = 1, b = "hi"; System.out.println(a + b);'],
  ["two variables with var in for", "", "for (var i = 0, j = 0; i < 2; i++) { }"],
  ["var with brackets in for", "", "int[][] a = {{1}}; for (var row[] : a) { }"],
  ["var without a value", "", "var x;"],
  ["var with null", "", "var x = null;"],
  ["a class named var", "class var { }", ""],
  ["main with any number of int", "class A { static void main(int... numbers) { } static void run() { main(1, true); } }", ""],
  ["instanceof between arrays of unrelated classes", "class C { } class D { }", "C[] c = null; System.out.println(c instanceof D[]);"],
];

/** What Java forbids about enums, records, constructors and the cases of a `switch`, no matter which types there are. */
const STRUCTURE_ERROR_CASES: readonly (readonly [declarations: string, statements: string])[] = [
  // JLS §8.9
  ["enum E { A; E() { super(); } }", ""],
  ["enum E { A; public E() { } }", ""],
  ["enum E { A; protected E() { } }", ""],
  ["enum E { A; public static E[] values() { return null; } }", ""],
  ["enum E { A; public static E valueOf(String s) { return null; } }", ""],
  [`enum E { A; public String name() { return ""; } }`, ""],
  ["enum E { A; public int ordinal() { return 1; } }", ""],
  ["enum E { A; public boolean equals(Object o) { return true; } }", ""],
  ["enum E { A; public int hashCode() { return 1; } }", ""],
  ["enum E { A; public int compareTo(E o) { return 1; } }", ""],
  ["abstract enum E { A }", ""],
  ["final enum E { A }", ""],
  ["enum E { A; static { A = null; } }", ""],
  ["enum E { A, B; static { A = B; } }", ""],
  ["enum E { A; E() { this(); } }", ""],
  ["enum E { A; E() { this(1); } E(int x) { this(); } }", ""],
  ["enum E { A; final int x; }", ""],
  ["enum E { A; final int x; E() { } }", ""],
  ["enum E { A; void values() { } }", ""],
  ["enum E { A; protected void finalize() { } }", ""],
  ["enum E { A; public E clone() { return this; } }", ""],
  // JLS §8.10
  ["record R(int x) { int y; }", ""],
  ["abstract record R(int x) { }", ""],
  ["record R(int hashCode) { }", ""],
  ["record R(int getClass) { }", ""],
  ["record R(int clone) { }", ""],
  ["record R(int notify) { }", ""],
  ["record R(int wait) { }", ""],
  ["record R(int finalize) { }", ""],
  ["record R(int x) { R() { } }", ""],
  ["record R(int x) { R() { this.x = 5; } }", ""],
  ["record R(int x) { R() { this(1); this.x = 5; } }", ""],
  ["record R(int x) { R(int y) { this.x = y; } }", ""],
  ["public record R(int x) { R(int x) { this.x = x; } }", ""],
  ["record R(int x) { private R(int x) { this.x = x; } }", ""],
  ["record R(int x) { private R { } }", ""],
  ["record R(int x) { R(int x) { } }", ""],
  ["record R(int x, int y) { R(int x, int y) { this.x = x; } }", ""],
  ["record R(int x) { R(int x) { this(); } R() { this(1); } }", ""],
  ["record R(int x) { R(int x) { super(); this.x = x; } }", ""],
  ["record R(int x) { R { super(); } }", ""],
  ["record R(int x) { R { this(1); } }", ""],
  ["record R(int x) { int x() { return x; } }", ""],
  ["record R(int x) { public long x() { return x; } }", ""],
  ["record R(int x) { private int x() { return x; } }", ""],
  ["record R(int x) { public static int x() { return 1; } }", ""],
  ["record R(int x) { public void x() { } }", ""],
  ["record R(int x) { String a() { return super.toString(); } }", ""],
  ["record R(int x) { int a() { return super.hashCode(); } }", ""],
  ["record R(int x) { boolean a() { return super.equals(null); } }", ""],
  ["record R(final int x) { }", ""],
  ["record R(int x) { R(String s) { } }", ""],
  ["record R(int x) { final int z = 1; }", ""],
  // JLS §8.3.1.2
  ["class X { final int v; X(int k) { if (k > 0) v = 1; } }", ""],
  ["class X { final int v; X(int k) { if (k > 0) return; v = 1; } }", ""],
  ["class X { final int v; X(int k) { switch (k) { case 1: v = 1; break; case 2: v = 2; } } }", ""],
  ["class X { final int v; X(int k) { for (int i = 0; i < k; v = 1) { } } }", ""],
  ["class X { final int v; X(int k) { a: for (int i = 0; i < k; v = 1) { if (i > 2) continue a; } } }", ""],
  ["class X { final int v; X(int k) { a: do { if (k++ == 0) continue a; v = 1; return; } while (k < 1); } }", ""],
  ["class X { final int v; X(int k) { a: b: do { if (k++ == 0) continue a; v = 1; return; } while (k < 1); } }", ""],
  ["class X { final int v; X(int k) { a: do { try { if (k++ == 0) continue a; } finally { k++; } v = 1; return; } while (k < 9); } }", ""],
  ["class X { final int v; X(int k) { a: while (true) { do { if (k++ > 3) break a; } while (true); } } }", ""],
  ["class X { final int v; X(int k) { a: for (int e : new int[k]) { v = e; break a; } } }", ""],
  // JLS §8.8
  ["class B { B(int i) { System.out.println(i); } } class S extends B { int x = 5; S() { super(x); } }", ""],
  ["class B { B(int i) { System.out.println(i); } } class S extends B { int x = 5; S() { super(this.x); } }", ""],
  ["class B { B(int i) { System.out.println(i); } } class S extends B { int m() { return 1; } S() { super(m()); } }", ""],
  ["class B { B(int i) { System.out.println(i); } } class S extends B { int m() { return 1; } S() { super(this.m()); } }", ""],
  ["class B { int y; B(int i) { } } class S extends B { S() { super(y); } }", ""],
  ["class B { int y; B(int i) { } } class S extends B { S() { super(super.y); } }", ""],
  ["class B { int g() { return 1; } B(int i) { } } class S extends B { S() { super(super.g()); } }", ""],
  ["class B { int g() { return 1; } B(int i) { } } class S extends B { S() { super(g()); } }", ""],
  ["class B { B(Object o) { } } class S extends B { S() { super(this); } }", ""],
  ["class B { B(Object o) { } } class S extends B { S() { super(S.this); } }", ""],
  ["class B { B(Object o) { } } class S extends B { S() { super(toString()); } }", ""],
  ["class B { B(Object o) { } } class S extends B { S() { super(hashCode()); } }", ""],
  ["class A { int x; A() { this(this.x); } A(int i) { } }", ""],
  ["class A { int x; A() { this(x); } A(int i) { } }", ""],
  ["class A { int x; A() { this(x = 5); } A(int i) { } }", ""],
  ["class A { final int x = 5; A() { this(x); } A(int i) { } }", ""],
  ["class A { A() { this(); } }", ""],
  ["class A { A() { this(1); } A(int i) { this(); } }", ""],
  [`class A { A() { this(1); } A(int i) { this(""); } A(String s) { this(); } }`, ""],
  ["class A { static A() { } }", ""],
  ["class A { final A() { } }", ""],
  ["class A { final int x; A() { } }", ""],
  ["class A { final int x; A() { this(1); x = 2; } A(int i) { x = i; } }", ""],
  ["class A { final int x; A() { this(1); this.x = 2; } A(int i) { x = i; } }", ""],
  ["interface I { I() { } }", ""],
  ["class A { int[] a; A() { this(a.length); } A(int i) { } }", ""],
  [`class A { String s; A() { this("a" + s); } A(String i) { } }`, ""],
  // JLS §14.11.1
  ["", "switch (1) { case 1: System.out.println(1); case 2 -> System.out.println(2); }"],
  ["", "int x = switch (1) { case 1: yield 1; default -> 2; };"],
  ["", "int x = switch (1) { case 1 -> 1; default: yield 2; };"],
  ["", "switch (1) { case 1 -> { } default: }"],
  ["", "switch (1) { case 1: case 1: }"],
  ["", "switch (1) { case 1, 1: }"],
  ["", "switch (1) { case 1 -> { } case 1 -> { } }"],
  ["", "switch (1) { case 1 + 1: case 2: }"],
  ["", "final int K = 2; switch (1) { case K: case 2: }"],
  ["", `switch ("a") { case "a": case "a": }`],
  ["", `switch ("a") { case "a" + "b": case "ab": }`],
  ["enum E { A, B }", "switch (E.A) { case A: case A: }"],
  ["enum E { A, B }", "switch (E.A) { case A: case E.A: }"],
  ["", "switch (1) { default: default: }"],
  ["", "switch (1) { default -> { } case 1 -> { } default -> { } }"],
  ["", "int x = switch (1) { default -> 1; default -> 2; };"],
  ["", "switch (1) { System.out.println(); case 1: }"],
  [`enum E { A, B; static E get() { System.out.println("BOOM"); return A; } }`, "switch (E.A) { case E.get().A -> { } case E.B -> { } }"],
  ["enum E { A, B; static E get() { return A; } }", "switch (E.A) { case E.get().A: }"],
  ["", "switch (1) { case default: }"],
];

/** Exceptions; for the texts of the messages see also `exceptions.test.ts`. */
const EXCEPTION_CASES: typeof LANGUAGE_CASES = [
  {
    name: "exceptions: static methods that hide others and declare less or are not inherited",
    source: `
      public class Main {
        interface I { static void i() { System.out.println("I.i"); } }
        static class A implements I {
          static void f() throws java.io.IOException { throw new java.io.FileNotFoundException("A.f"); }
          private static void p() { System.out.println("A.p"); }
        }
        static class B extends A {
          static void f() throws java.io.FileNotFoundException { throw new java.io.FileNotFoundException("B.f"); }
          static void p() throws Exception { System.out.println("B.p"); }
          static void i() throws Exception { System.out.println("B.i"); }
        }
        public static void main(String[] args) throws Exception {
          try { B.f(); } catch (java.io.FileNotFoundException e) { System.out.println(e); }
          try { A.f(); } catch (java.io.IOException e) { System.out.println(e); }
          B.p(); B.i(); I.i(); A.p();
        }
      }`,
  },
  {
    name: "exceptions: chains of causes with a cycle, and which classes let initCause() set the cause",
    source: `
      public class Main {
        static void set(Throwable t, Throwable cause) {
          try { t.initCause(cause); System.out.println("ok " + t.getCause()); }
          catch (IllegalStateException e) { System.out.println(e.getMessage() + " " + (e.getCause() == t)); }
        }
        public static void main(String[] args) {
          set(new ExceptionInInitializerError(), new Error("a"));
          set(new ExceptionInInitializerError("text"), null);
          set(new ExceptionInInitializerError(new Error("b")), new Error("a"));
          set(new NoClassDefFoundError("text"), new Error("a"));
          set(new LinkageError("text"), new Error("a"));
          Throwable a = new Exception("a"), b = new Exception("b"), c = new Exception("c");
          set(a, b); set(b, c); set(c, b);
          Throwable t = a;
          for (int i = 0; i < 6; i++) { System.out.println(t); t = t.getCause(); }
        }
      }`,
  },
  {
    name: "exceptions: UncheckedIOException needs a cause",
    source: `
      import java.io.*;
      public class Main {
        public static void main(String[] args) {
          try { throw new UncheckedIOException(null); } catch (RuntimeException e) { System.out.println(e); }
          try { throw new UncheckedIOException("m", null); } catch (RuntimeException e) { System.out.println(e); }
          try { throw new UncheckedIOException("m", new IOException("c")); }
          catch (UncheckedIOException e) { System.out.println(e + " " + e.getCause()); }
          System.out.println(new UncheckedIOException(new EOFException()));
          IOException cause = new UncheckedIOException(new EOFException("end")).getCause();
          Throwable same = ((RuntimeException) new UncheckedIOException(cause)).getCause();
          System.out.println(cause.getMessage() + (same == cause));
        }
      }`,
  },
  {
    name: "exceptions: classes with short names in the text of a ClassCastException",
    source: `
      class A { }
      class B { }
      public class Main {
        static void show(String text) {
          System.out.println(text.substring(0, text.indexOf("(")) + text.contains("java.base") + text.contains("unnamed"));
        }
        static void cast(Object o) {
          try { B b = (B) o; } catch (ClassCastException e) { show(e.getMessage()); }
        }
        public static void main(String[] args) {
          cast(new A()); cast(new A[1]); cast(new A[1][1]); cast(new int[1]); cast(new int[1][1]); cast("text"); cast(new String[1]);
          try { int[] a = (int[]) (Object) new A(); } catch (ClassCastException e) { show(e.getMessage()); }
        }
      }`,
  },
  {
    name: "exceptions: class names in the messages of String.format",
    source: `
      class Exception extends RuntimeException { Exception(String text) { super(text); } }
      public class Main {
        static class Inner { }
        static class MyError extends RuntimeException { }
        enum Color { RED }
        static void show(String format, Object o) {
          try { System.out.println(String.format(format, o)); } catch (java.util.IllegalFormatException e) { System.out.println(e.getMessage()); }
        }
        public static void main(String[] args) {
          show("%d", new java.io.IOException("x")); show("%d", new java.lang.Exception("x")); show("%d", new Exception("x"));
          show("%d", new RuntimeException()); show("%d", new java.util.ArrayList<String>()); show("%d", new java.util.HashMap<String, Integer>());
          show("%d", new StringBuilder("x")); show("%d", new Inner()); show("%c", new MyError()); show("%.2f", Color.RED); show("%d", "x");
          show("%d", new int[1]); show("%d", new char[1]); show("%d", new int[1][1]);
          try { String.format("%d", (Object) new Inner[1]); } catch (java.util.IllegalFormatException e) { System.out.println(e); }
          try { String.format("%d", (Object) new String[1]); } catch (java.util.IllegalFormatException e) { System.out.println(e); }
          try { String.format("%d", 1.5); } catch (java.util.IllegalFormatException e) { System.out.println(e); }
        }
      }`,
  },
  {
    name: "exceptions: messages of casts to int and to the classes of numbers",
    source: `
      public class Main {
        interface Cast { void run(Object o); }
        static class ToInt implements Cast { public void run(Object o) { int x = (int) o; System.out.println(x); } }
        static class ToInteger implements Cast { public void run(Object o) { Integer x = (Integer) o; System.out.println(x); } }
        static class ToDouble implements Cast { public void run(Object o) { Double x = (Double) o; System.out.println(x == null); } }
        static class ToLong implements Cast { public void run(Object o) { Long x = (Long) o; System.out.println(x == null); } }
        public static void main(String[] args) {
          Cast[] casts = { new ToInt(), new ToInteger(), new ToDouble(), new ToLong() };
          Object[] all = { 5, "hi", new int[1], new String[1], new java.util.ArrayList<String>(), null };
          for (Cast cast : casts) {
            for (Object o : all) {
              try { cast.run(o); }
              catch (ClassCastException e) { System.out.println(e.getMessage()); }
              catch (NullPointerException e) { System.out.println("null"); }
            }
          }
        }
      }`,
  },
  {
    name: "own classes with the names of library classes and of classes inside them",
    source: `
      class List<T> {
        private static class ListNode<T> { T content; ListNode<T> next; ListNode(T content) { this.content = content; } }
        private ListNode<T> first;
        void prepend(T content) { ListNode<T> node = new ListNode<>(content); node.next = first; first = node; }
        T front() { return first.content; }
      }
      class ArrayList { int size = 7; }
      class MapEntry { String key = "own"; }
      class QueueNode { int number = 3; }
      class Client { String name = "Ada"; }
      public class Main {
        public static void main(String[] args) {
          List<String> list = new List<>();
          list.prepend("b"); list.prepend("a");
          java.util.HashMap<String, Integer> map = new java.util.HashMap<>();
          map.put("x", 1); map.put("x", map.get("x") + 1);
          System.out.println(list.front() + " " + map.get("x") + " " + map + " " + new ArrayList().size);
          System.out.println(new MapEntry().key + new QueueNode().number + new Client().name);
        }
      }`,
  },
  {
    name: "exceptions: own classes with the names of java.lang classes",
    source: `
      class Exception { public String toString() { return "own"; } }
      class Error extends java.lang.Error { Error(String text) { super(text); } }
      class Throwable { }
      class Boom { static int x = 1 / Main.zero; }
      public class Main {
        static int zero = 0;
        static void run(int k) throws java.lang.Exception {
          if (k == 0) throw new java.lang.Exception("library");
          if (k == 1) throw new Error("mine");
          if (k == 2) throw new java.lang.Error("not mine");
          System.out.println(Boom.x);
        }
        public static void main(String[] args) {
          System.out.println(new Exception());
          for (int k = 0; k < 5; k++) {
            try { run(k); }
            catch (Error e) { System.out.println("own " + e); }
            catch (java.lang.Exception | java.lang.Error e) {
              java.lang.Throwable cause = e.getCause();
              String text = cause == null ? "-" : cause.getMessage().replace("oracle-exec", "main");
              System.out.println(e + " " + (e instanceof java.lang.Error) + " " + text);
            }
          }
          java.lang.Throwable[] all = { new Error("a"), new java.lang.Exception("b") };
          System.out.println((java.lang.Exception) all[1]);
        }
      }`,
  },
  {
    name: "exceptions: clone in an interface may announce any exception",
    source: `
      interface Copy { Object clone() throws java.io.IOException; }
      interface Late { default Object clone() throws java.io.IOException { throw new java.io.EOFException("late"); } }
      class Sheep implements Copy { public Object clone() { return this; } }
      public class Main {
        static String copy(Copy c) {
          try { return "" + (c.clone() == c); } catch (java.io.IOException e) { return "no"; }
        }
        public static void main(String[] args) {
          Sheep dolly = new Sheep();
          System.out.println(copy(dolly) + (dolly.clone() == dolly));
        }
      }`,
  },
  {
    name: "exceptions: a method inherited from several places throws only what all of them announce",
    source: `
      class A extends Exception { }
      class B extends A { }
      class C extends Exception { }
      interface None { void f(); }
      interface OnlyA { void f() throws A; }
      interface OnlyC { void f() throws C; }
      interface Both { void f() throws A, C; }
      interface SubAndC { void f() throws B, C; }
      interface Quiet extends OnlyA, None { }
      interface Quiet2 extends None, OnlyA { }
      interface Quieter extends Quiet { }
      interface Disjoint extends OnlyA, OnlyC { }
      interface Narrow extends Both, SubAndC { }
      abstract class Base { public abstract void f() throws A; }
      abstract class FromBase extends Base implements OnlyC { void call() { f(); this.f(); } }
      abstract class FromInterfaces implements OnlyA, None { }
      interface Take<T> { void take(T t) throws A; }
      interface TakeAll<T> { void take(T t); }
      interface Taker extends Take<String>, TakeAll<String> { }
      class Impl extends FromBase implements Quiet, Quiet2, Quieter, Disjoint, Narrow {
        public void f() { System.out.print("f "); }
      }
      class Holder<X extends Quiet> { void run(X x) { x.f(); } }
      class Impl2 extends FromInterfaces { public void f() { System.out.print("g "); } }
      class Impl3 implements Taker { public void take(String s) { System.out.println(s); } }
      public class Main {
        static void run(Quiet a, Quiet2 b, Quieter c, Disjoint d, FromBase e, FromInterfaces g, Taker t) {
          a.f(); b.f(); c.f(); d.f(); e.f(); g.f(); e.call(); t.take("t");
        }
        static void narrow(Narrow n) {
          try { n.f(); } catch (B | C e) { System.out.println("never"); }
        }
        public static void main(String[] args) {
          Impl i = new Impl();
          run(i, i, i, i, i, new Impl2(), new Impl3());
          new Holder<Impl>().run(i);
          narrow(i);
        }
      }`,
  },
  {
    name: "exceptions: a constructor that ends with throw needs no value for final fields",
    source: `
      class Age {
        final int value;
        Age(int k) {
          if (k < 0) throw new IllegalArgumentException("a" + k);
          else if (k == 0) { value = 100; return; }
          value = k;
        }
        Age(String s) { throw new IllegalStateException(s); }
        Age(boolean b) { if (true) throw new IllegalStateException("b"); }
        Age(int a, int b) { switch (a) { case 1: value = b; break; case 2: value = -b; break; default: throw new ArithmeticException(); } }
        Age(int a, int b, int c) { switch (a) { case 1 -> value = b; case 2 -> { value = c; } default -> throw new ArithmeticException("s"); } }
        Age(char c) { for (;;) { if (c == 'x') { value = 1; break; } if (c == 'y') throw new IllegalStateException("y"); c = 'x'; } }
        Age(int[] a) { b: do { if (a.length > 9) continue b; value = a.length; return; } while (true); }
        Age(long n) { outer: for (;;) { for (;;) { if (n++ > 3) continue outer; if (n > 2) break outer; } } value = (int) n; }
        Age(int[] a, int n) { a: do { try { if (n++ < 2) continue a; } finally { n++; } } while (n < 5); value = n; }
        Age(double d) { try { if (d < 0) throw new IllegalStateException("d"); } finally { value = 7; } }
      }
      record Name(String text) {
        Name(String text) { if (text == null) throw new NullPointerException("text"); this.text = text; }
      }
      public class Main {
        public static void main(String[] args) {
          for (int k = 0; k < 11; k++) {
            try {
              Age age = switch (k) {
                case 0 -> new Age(-1); case 1 -> new Age(0); case 2 -> new Age(3); case 3 -> new Age("s");
                case 4 -> new Age(true); case 5 -> new Age(2, 5); case 6 -> new Age(3, 5); case 7 -> new Age(2, 5, 6);
                case 8 -> new Age('y'); case 9 -> new Age('z'); default -> new Age(1.5);
              };
              System.out.println(age.value);
            } catch (RuntimeException e) { System.out.println(e); }
          }
          System.out.println(new Age(new int[3]).value + " " + new Age(0L).value + " " + new Age(new int[0], 1).value);
          System.out.println(new Name("n"));
          try { new Name(null); } catch (NullPointerException e) { System.out.println(e.getMessage()); }
        }
      }`,
  },
  {
    name: "exceptions: throw, throws and instanceof with a type parameter",
    source: `
      class Box<T extends Exception> {
        T content;
        Box(T content) { this.content = content; }
        void open() throws T { T t = content; if (t != null) throw t; }
        void twice() throws T { open(); throw content; }
        boolean isSame(T other) { return other instanceof T && content instanceof RuntimeException; }
        String check() { try { open(); return "empty"; } catch (RuntimeException e) { return "run " + e; } catch (Exception e) { return "ex " + e; } }
      }
      public class Main {
        public static void main(String[] args) throws Exception {
          Box<Exception> a = new Box<>(new Exception("a"));
          Box<RuntimeException> b = new Box<>(new IllegalStateException("b"));
          System.out.println(a.check() + " " + b.check() + " " + new Box<Exception>(null).check());
          System.out.println(a.isSame(new Exception()) + " " + b.isSame(new IllegalStateException()));
          try { a.twice(); } catch (Exception e) { System.out.println(e); }
        }
      }`,
  },
  {
    name: "exceptions: throw and new with ?: and switch",
    source: `
      class A extends Exception { A(String text) { super(text); } }
      class B extends A { B() { super("b"); } }
      class C extends Exception { }
      public class Main {
        static void one(int k) throws A { throw k > 0 ? new A("a") : new B(); }
        static void two(int k) throws Exception { throw switch (k) { case 0 -> new A("a"); case 1 -> throw new B(); default -> new C(); }; }
        static void three(int k) { throw k > 0 ? new IllegalStateException("i") : new ArithmeticException(); }
        static void four(int k) { throw new RuntimeException("m" + k, k > 0 ? new A("z") : null); }
        static void five(int k) { throw new IllegalStateException(switch (k) { case 0 -> new C(); case 1 -> new Error("u"); default -> null; }); }
        static void six(int k) { throw new AssertionError(k > 0 ? 5 : 'x'); }
        public static void main(String[] args) {
          for (int k = 0; k < 18; k++) {
            try {
              switch (k / 3) {
                case 0 -> one(k % 3); case 1 -> two(k % 3); case 2 -> three(k % 3);
                case 3 -> four(k % 3); case 4 -> five(k % 3); default -> six(k % 3);
              }
            } catch (Throwable e) { System.out.println(e + " / " + e.getCause()); }
          }
        }
      }`,
  },
  {
    name: "exceptions: names of nested exception classes",
    source: `
      class Outer {
        static class Lost extends RuntimeException { Lost(String text) { super(text); } }
        static class Deep { static class Low extends Exception { } }
      }
      public class Main {
        static class Own extends Outer.Lost { Own() { super("own"); } }
        static void run(int k) throws Outer.Deep.Low {
          if (k == 0) throw new Outer.Lost("a");
          if (k == 1) throw new Outer.Deep.Low();
          throw new Main.Own();
        }
        public static void main(String[] args) {
          for (int k = 0; k < 3; k++) {
            try { run(k); }
            catch (Main.Own e) { System.out.println("own " + e.getMessage()); }
            catch (Outer.Lost | Outer.Deep.Low e) { System.out.println(e.getMessage() + (e instanceof Outer.Lost)); }
          }
        }
      }`,
  },
  {
    name: "exceptions: enums, arrays and constants of classes that cannot be initialized",
    source: `
      public class Main {
        static int check(int v) {
          System.out.println("check " + v);
          if (v < 0) throw new IllegalArgumentException("negative " + v);
          return v;
        }
        enum Color {
          RED(1), BLUE(-1), GREEN(2);
          Color(int w) { Main.check(w); System.out.println(name()); }
          static int three() { return 3; }
        }
        enum Broken { ONE; Broken() { throw new Error("one"); } }
        enum Uses { ONE(Color.RED.ordinal()); Uses(int i) { } }
        enum Safe { ONE, TWO; static final int K = 5; static int n = Main.check(7); }
        static class Field { static final int K = 3; static int[] a = new int[-1]; static int b = 2; int c = 1; }
        static class Child extends Field { static int d = 1; static void f() { } }
        static class Catches { static int v; static { try { v = Main.check(-3); } catch (IllegalArgumentException e) { v = 9; } finally { v++; } } }
        static void use(int k) {
          switch (k) {
            case 0: System.out.println(Color.RED); break;
            case 1: System.out.println(Color.three() + Color.values().length); break;
            case 2: System.out.println(Color.valueOf("RED")); break;
            case 3: System.out.println(Broken.ONE); break;
            case 4: System.out.println(Uses.ONE); break;
            case 5: System.out.println(Safe.K); break;
            case 6: System.out.println(Safe.n + " " + Safe.TWO); break;
            case 7: System.out.println(Field.K + new Field[2].length); break;
            case 8: Child.f(); break;
            case 9: Field.b = 5; break;
            case 10: System.out.println(new Field().c); break;
            case 11: System.out.println(Catches.v); break;
          }
        }
        public static void main(String[] args) {
          for (int k = 0; k < 12; k++) {
            for (int time = 0; time < 2; time++) {
              System.out.println(k + "." + time);
              try { use(k); }
              catch (Throwable e) {
                // The text names the thread; the one of the oracle has another name than in a normal run.
                for (Throwable t = e; t != null; t = t.getCause()) System.out.println(t.toString().replace("oracle-exec", "main"));
              }
            }
          }
        }
      }`,
  },
  {
    name: "exceptions: parentheses around variables and conditions",
    source: `
      public class Main {
        static int f(int k) {
          while ((true)) { if (k > 2) throw new IllegalStateException("f" + k); k++; }
        }
        static int g(int k) { for (; ((true)); ) { if (k > 2) return k; k++; } }
        static void h() throws CloneNotSupportedException {
          try { throw new CloneNotSupportedException("h"); } catch (Exception e) { throw (e); }
        }
        public static void main(String[] args) {
          try { f(0); } catch (RuntimeException e) { (e) = new RuntimeException((e).getMessage() + g(0)); System.out.println(e); }
          try { h(); } catch (CloneNotSupportedException e) { System.out.println(e); }
        }
      }`,
  },
  {
    name: "collections that contain themselves",
    source: `
      import java.util.*;
      public class Main {
        public static void main(String[] args) {
          ArrayList<Object> list = new ArrayList<>();
          list.add(1); list.add(list); list.add(null);
          System.out.println(list);
          HashMap<String, Object> map = new HashMap<>();
          map.put("a", map); map.put("b", null); map.put("c", "x");
          System.out.println(map);
          ArrayList<Object> outer = new ArrayList<>();
          outer.add(map); outer.add(list); outer.add(outer);
          System.out.println(outer);
          ArrayList<Object> first = new ArrayList<>(), second = new ArrayList<>();
          first.add(second); second.add(first);
          try { System.out.println(first); } catch (StackOverflowError e) { System.out.println("toString"); }
          try { System.out.println(first.hashCode()); } catch (StackOverflowError e) { System.out.println("hashCode"); }
          try { System.out.println(first.equals(second)); } catch (StackOverflowError e) { System.out.println("equals"); }
        }
      }`,
  },
  {
    name: "exceptions: every way out of try, catch and finally",
    source: `
      public class Main {
        static class Eigene extends Exception {
          final int code;
          Eigene(String text, int code) { super(text); this.code = code; }
        }
        static class Spezielle extends Eigene {
          Spezielle() { super("speziell", 7); }
          @Override public String getMessage() { return "S:" + super.getMessage(); }
        }
        static StringBuilder log;
        static void leave(int how) throws Eigene {
          if (how == 1) throw new Eigene("eigen", how);
          if (how == 2) throw new Spezielle();
          if (how == 3) throw new IllegalStateException("zustand");
          if (how == 4) { int[] a = new int[how]; a[how] = 1; }
          if (how == 5) throw new Error("fehler");
        }
        /** Leaves the body, the catch and the finally block in every way there is. */
        static int run(int body, int inCatch, int inFinally) throws Eigene {
          int rounds = 0;
          outer:
          while (rounds++ < 2) {
            for (int i = 0; i < 2; i++) {
              try {
                log.append("t");
                leave(body);
                if (body == 6) return 10 + i;
                if (body == 7) break;
                if (body == 8) continue outer;
              } catch (Spezielle | IllegalStateException e) {
                log.append("[" + e.getMessage() + "]");
                leave(inCatch);
                if (inCatch == 6) return 20 + i;
                if (inCatch == 7) break outer;
                if (inCatch == 8) continue;
                if (inCatch == 9) throw e;
              } catch (Eigene e) {
                log.append(e.code);
                leave(inCatch);
              } finally {
                log.append("f");
                leave(inFinally);
                if (inFinally == 6) return 30 + i;
                if (inFinally == 7) break;
                if (inFinally == 8) continue outer;
              }
              log.append("n");
            }
            log.append("w");
          }
          return rounds;
        }
        public static void main(String[] args) {
          for (int i = 0; i < 9; i++) {
            for (int k = 0; k < 10; k++) {
              for (int m = 0; m < 9; m++) {
                log = new StringBuilder();
                String result;
                try { result = "" + run(i, k, m); } catch (Throwable e) { result = e.toString(); }
                System.out.println(i + " " + k + " " + m + " " + log + " " + result);
              }
            }
          }
        }
      }
    `,
  },
  {
    name: "exceptions: getMessage(), toString() and getCause() of runtime errors",
    source: `
      import java.util.*;
      public class Main {
        static class Knoten {
          int wert;
          Knoten next;
          int[] zahlen;
          static Knoten wurzel;
          Knoten weiter() { return next; }
        }
        static Knoten suche(int tiefe, String name) { return null; }
        static void zeige(int fall, Throwable e) {
          System.out.println(fall + " " + e + " | " + e.getMessage() + " | " + e.getCause());
        }
        static void fall(int k) {
          Knoten knoten = null;
          Knoten[] feld = new Knoten[3];
          String text = null;
          Integer zahl = null;
          Object objekt = "text";
          ArrayList<String> liste = null;
          switch (k) {
            case 0: System.out.println(knoten.wert); break;
            case 1: knoten.wert = 1; break;
            case 2: knoten.weiter(); break;
            case 3: feld[1].weiter(); break;
            case 4: new Knoten().next.next = null; break;
            case 5: suche(1, "").weiter(); break;
            case 6: Knoten.wurzel.weiter(); break;
            case 7: new Knoten().zahlen[0]++; break;
            case 8: System.out.println(new Knoten().zahlen.length); break;
            case 9: text.length(); break;
            case 10: liste.add("a"); break;
            case 11: int summe = zahl + 1; break;
            case 12: "abc".compareTo(null); break;
            case 13: Integer.parseInt(""); break;
            case 14: Integer.parseInt(null); break;
            case 15: Integer.parseInt("12a"); break;
            case 16: Double.parseDouble("x"); break;
            case 17: feld[3] = null; break;
            case 18: feld[-1].wert = 2; break;
            case 19: int[] neu = new int[-5]; break;
            case 20: "abc".charAt(3); break;
            case 21: "abc".substring(2, 1); break;
            case 22: new ArrayList<Integer>().get(0); break;
            case 23: new ArrayList<String>().remove("x".length()); break;
            case 24: new Scanner("a").nextInt(); break;
            case 25: new Scanner("").next(); break;
            case 26: System.out.println(5 % (k - 26)); break;
            case 27: Integer falsch = (Integer) objekt; break;
            case 28: "abc".contains(text); break;
            case 29: throw null;
            case 30: throw new RuntimeException(new Exception("innen"));
            case 31: throw new RuntimeException("aussen", new Exception());
            case 32: throw new IllegalArgumentException();
            default: System.out.println("Fall " + k);
          }
        }
        public static void main(String[] args) {
          for (int k = 0; k < 34; k++) {
            try { fall(k); } catch (Exception e) { zeige(k, e); }
          }
        }
      }
    `,
  },
  {
    name: "exceptions: static fields and blocks, constructors",
    source: `
      public class Main {
        static void log(String text) { System.out.println(text); }
        static int bad(String name) { log("Startwert " + name); return Integer.parseInt(name); }
        static class Feld { static int[] f = {1}; static int x = f[1]; static void go() { Main.log("nie"); } }
        static class Block { static int y = 1; static { if (y == 1) throw new Error("Block"); } }
        static class Erbt extends Block { static int z = Main.bad("5"); }
        static class Geht { static int n; static { try { n = Main.bad("x"); } catch (NumberFormatException e) { n = 7; } finally { Main.log("fertig"); } } }
        static class Objekt {
          int a = Main.bad("3");
          int b;
          Objekt(int teiler) {
            try { b = a / teiler; } catch (ArithmeticException e) { throw new IllegalArgumentException("Teiler " + teiler, e); }
            Main.log("Objekt " + b);
          }
        }
        public static void main(String[] args) {
          for (int i = 0; i < 2; i++) {
            try { Feld.go(); } catch (ExceptionInInitializerError e) { log(e + " " + e.getMessage() + " " + e.getCause()); } catch (NoClassDefFoundError e) { log(e.toString()); }
            try { log("" + Erbt.z); } catch (Error e) { log(e.toString()); }
          }
          log("" + Geht.n);
          for (int i = 0; i < 2; i++) {
            Objekt o = null;
            try { o = new Objekt(i); } catch (RuntimeException e) { log(e.getMessage() + " " + e.getCause().getMessage()); }
            log(o == null ? "kein Objekt" : "Objekt da");
          }
        }
      }
    `,
  },
  {
    name: "exceptions: calls, interfaces, switch, rethrow, stack overflow",
    source: `
      import java.io.IOException;
      public class Main {
        static int tiefe = 0;
        static void endlos() { tiefe++; endlos(); }
        static void datei(boolean kaputt) throws IOException { if (kaputt) throw new IOException("Datei"); }
        interface Aktion { int tu(int n) throws Exception; }
        static class Teilt implements Aktion { public int tu(int n) { return 12 / n; } }
        static class Wirft implements Aktion { public int tu(int n) throws IOException { Main.datei(n > 1); return n; } }
        static class IllegalMoveException extends RuntimeException {
          private static int anzahl = 0;
          IllegalMoveException(int feld) { super("Feld " + feld); anzahl++; }
        }
        static class Stumm extends RuntimeException { @Override public String toString() { return "Stumm!"; } }
        static int wert(int n) {
          return switch (n) {
            case 0 -> 1;
            case 1 -> { try { yield 10 / (n - 1); } catch (ArithmeticException e) { yield -1; } finally { System.out.println("yield"); } }
            default -> throw new IllegalMoveException(n);
          };
        }
        static void nochmal(int n) throws IOException {
          try { datei(n == 1); if (n == 2) throw new IllegalStateException("zwei"); } catch (final Exception e) { System.out.println("weiter " + e.getMessage()); throw e; }
        }
        public static void main(String[] args) throws Exception {
          try { endlos(); } catch (StackOverflowError e) { System.out.println((tiefe > 100) + " " + e + " " + e.getMessage()); }
          Aktion[] aktionen = {new Teilt(), new Wirft()};
          for (int n = 0; n < 3; n++) {
            for (Aktion a : aktionen) {
              try { System.out.println(a.tu(n)); } catch (IOException | ArithmeticException e) { System.out.println(e); }
            }
            try { System.out.println(wert(n)); } catch (IllegalMoveException e) { System.out.println(e.getMessage() + IllegalMoveException.anzahl); }
            try { nochmal(n); } catch (IOException e) { System.out.println("IO"); } catch (RuntimeException e) { System.out.println("Laufzeit"); }
          }
          try { throw new Stumm(); } catch (Stumm e) { System.out.println(e + " " + e.getMessage()); }
          Throwable t = new Exception("a", null);
          System.out.println(t.getCause() + " " + (t instanceof RuntimeException) + " " + (t instanceof Exception));
          Exception mitUrsache = new Exception("b");
          mitUrsache.initCause(t);
          System.out.println(mitUrsache.getCause().getMessage() + " " + mitUrsache.getCause().equals(t));
          try { throw new Error("eigener Error"); } catch (Throwable e) { System.out.println(e); }
          StringBuilder sb = new StringBuilder();
          for (int i = 0; ; i++) { try { if (i == 3) break; if (i == 1) continue; sb.append(i); } finally { sb.append("f"); } }
          System.out.println(sb);
        }
      }
    `,
  },
  {
    name: "exceptions: when operands, operators and stores fail",
    source: `
      public class Main {
        static Integer nul = null;
        static int[] a = {1, 2, 3};
        static Integer[] b = {1, null};
        static int g(int k) { System.out.println("g" + k); return k; }
        static Integer n(int k) { System.out.println("n" + k); return null; }
        static String sn(int k) { System.out.println("sn" + k); return "s"; }
        static int two(int x, int y) { return x + y; }
        static class T { public String toString() { System.out.println("ts"); return "T"; } }
        static T t(int k) { System.out.println("t" + k); return new T(); }
        static void c(String s, Exception e) { System.out.println(s + " " + e.getMessage()); }
        static Integer f = null;
        Integer h;
        static double d = 1.5;
        public static void main(String[] args) {
          try { int x = n(1) + g(1); } catch (RuntimeException e) { c("a", e); }
          try { int x = g(2) + n(2); } catch (RuntimeException e) { c("b", e); }
          try { boolean x = n(3) < g(3); } catch (RuntimeException e) { c("c", e); }
          try { boolean x = n(4) == g(4); } catch (RuntimeException e) { c("d", e); }
          System.out.println(n(5) == n(6));
          try { System.out.println(n(8) + sn(8)); } catch (RuntimeException e) { c("f", e); }
          try { two(n(9), g(9)); } catch (RuntimeException e) { c("g", e); }
          try { a[n(10)] = g(10); } catch (RuntimeException e) { c("h", e); }
          try { a[g(11)] = n(11); } catch (RuntimeException e) { c("i", e); }
          try { a[g(12)] += n(12); } catch (RuntimeException e) { c("j", e); }
          try { f += g(14); } catch (RuntimeException e) { c("l", e); }
          try { d = d * n(17) + g(17); } catch (RuntimeException e) { c("p", e); }
          try { d = n(18) / d + g(18); } catch (RuntimeException e) { c("q", e); }
          System.out.println(t(1) + ("x" + g(19)));
          System.out.println(t(2) + "x" + t(3));
          System.out.println("x" + t(4) + g(20));
          try { System.out.println(t(5) + (g(0) / 0 + "x")); } catch (RuntimeException e) { c("r", e); }
          try { a[g(5)] = g(21); } catch (RuntimeException e) { c("s", e); }
          try { a[g(5)] += g(22); } catch (RuntimeException e) { c("t", e); }
          int[] z = null;
          try { z[g(5)] = g(23); } catch (RuntimeException e) { c("u", e); }
          try { z[g(5)] += g(24); } catch (RuntimeException e) { c("v", e); }
          Main m = null;
          try { m.h = g(25); } catch (RuntimeException e) { c("w", e); }
          try { m.k(g(27)); } catch (RuntimeException e) { c("y", e); }
          String s = null;
          try { s.charAt(g(28)); } catch (RuntimeException e) { c("z", e); }
          try { "abc".substring(n(29), g(29)); } catch (RuntimeException e) { c("A", e); }
          try { Math.max(n(30), g(30)); } catch (RuntimeException e) { c("B", e); }
          int i = 1;
          try { i = i++ + n(31); } catch (RuntimeException e) { c("C" + i, e); }
          try { i += n(32); } catch (RuntimeException e) { c("D" + i, e); }
          try { a[i++] = i / 0; } catch (RuntimeException e) { c("E" + i, e); }
          try { i = g(3) / 0; } catch (RuntimeException e) { c("F" + i, e); }
          try { a[1] = a[0] = n(33); } catch (RuntimeException e) { c("G" + a[1] + a[0], e); }
          int[] q = {1, 2};
          try { int[] r = new int[]{g(34), n(34), g(35)}; } catch (RuntimeException e) { c("H", e); }
          try { int[][] r = new int[g(36)][g(-1)]; } catch (RuntimeException e) { c("I", e); }
          try { int[][] r = new int[g(-2)][g(-1)]; } catch (RuntimeException e) { c("J", e); }
          try { q[g(0)]++; q[g(7)]++; } catch (RuntimeException e) { c("K" + q[0], e); }
          Object o = "s";
          try { i = (Integer) o + g(37); } catch (RuntimeException e) { c("L", e); }
          try { switch (n(38)) { case 1: g(38); break; default: g(39); } } catch (RuntimeException e) { c("M", e); }
        }
        void k(int i) { }
      }
    `,
  },
  {
    name: "exceptions: String methods without a String or with null as argument",
    source: `
      public class Main {
        enum Farbe { ROT }
        static void fall(int k, String text) {
          String nichts = null;
          Integer zahl = null;
          Farbe farbe = null;
          try {
            switch (k) {
              case 0: System.out.println(text.indexOf("a")); break;
              case 1: System.out.println(text.indexOf("a", 0)); break;
              case 2: System.out.println(text.indexOf('a')); break;
              case 3: System.out.println(text.indexOf('a', 1)); break;
              case 4: System.out.println(text.contains("a")); break;
              case 5: System.out.println(text.startsWith("a")); break;
              case 6: System.out.println(text.endsWith("a")); break;
              case 7: System.out.println(text.compareTo("a")); break;
              case 8: System.out.println(text.compareToIgnoreCase("a")); break;
              case 9: System.out.println(text.replace("a", "b")); break;
              case 10: System.out.println(text.replace('a', 'b')); break;
              case 11: System.out.println(text.lastIndexOf("a")); break;
              case 12: System.out.println(text.lastIndexOf('a')); break;
              case 13: System.out.println(text.split("a").length); break;
              case 14: System.out.println(text.split("a", 2).length); break;
              case 15: System.out.println(text.length()); break;
              case 16: System.out.println(text.charAt(0)); break;
              case 17: System.out.println(text.substring(1)); break;
              case 18: System.out.println(text.substring(1, 2)); break;
              case 19: System.out.println(text.equals("a")); break;
              case 20: System.out.println(text.equalsIgnoreCase("a")); break;
              case 21: System.out.println(text.isEmpty()); break;
              case 22: System.out.println(text.isBlank()); break;
              case 23: System.out.println(text.trim()); break;
              case 24: System.out.println(text.toUpperCase()); break;
              case 25: System.out.println(text.toLowerCase()); break;
              case 26: System.out.println(text.toCharArray().length); break;
              case 27: System.out.println(text.repeat(2)); break;
              case 28: System.out.println(text.concat("a")); break;
              case 29: System.out.println(text.hashCode()); break;
              case 30: System.out.println(text.toString()); break;
              case 31: System.out.println(text.indexOf(nichts)); break;
              case 32: System.out.println(text.indexOf(nichts, 0)); break;
              case 33: System.out.println(text.contains(nichts)); break;
              case 34: System.out.println(text.startsWith(nichts)); break;
              case 35: System.out.println(text.endsWith(nichts)); break;
              case 36: System.out.println(text.compareTo(nichts)); break;
              case 37: System.out.println(text.compareToIgnoreCase(nichts)); break;
              case 38: System.out.println(text.replace(nichts, "b")); break;
              case 39: System.out.println(text.replace("a", nichts)); break;
              case 40: System.out.println(text.lastIndexOf(nichts)); break;
              case 41: System.out.println(text.concat(nichts)); break;
              case 42: System.out.println(text.equals(nichts)); break;
              case 43: System.out.println(text.equalsIgnoreCase(nichts)); break;
              case 44: System.out.println(zahl.equals(1)); break;
              case 45: System.out.println(zahl.hashCode()); break;
              case 46: System.out.println(zahl.toString()); break;
              case 47: System.out.println(farbe.equals(Farbe.ROT)); break;
            }
          } catch (NullPointerException e) { System.out.println(k + " " + e.getMessage()); }
        }
        public static void main(String[] args) {
          for (int k = 0; k <= 47; k++) { fall(k, null); fall(k, "abc"); }
        }
      }
    `,
  },
  {
    name: "exceptions: checked exceptions of constructors and of a finally that never ends",
    source: `
      import java.io.*;
      public class Main {
        static class Feld {
          int n = Main.lies(1);
          Feld() throws Exception { }
          Feld(int i) throws IOException { this.n += i; }
        }
        static int lies(int k) throws IOException { if (k == 0) throw new IOException("leer"); return k; }
        static class Basis { public void laufe() { System.out.println("Basis"); } }
        interface Laeufer { void laufe() throws IOException; }
        static class Kind extends Basis implements Laeufer { }
        static void ende(int art) {
          aussen:
          for (int i = 0; i < 3; i++) {
            try {
              System.out.print(art + ":" + i + " ");
              lies(0);
            } finally {
              if (art == 0) { if (i == 0) continue; else break; }
              else if (art == 1) { { continue aussen; } }
              else { switch (i) { case 1: break aussen; default: continue; } }
            }
          }
          System.out.println("weiter");
        }
        public static void main(String[] args) throws Exception {
          System.out.println(new Feld().n + new Feld(2).n);
          new Kind().laufe();
          for (int art = 0; art < 3; art++) ende(art);
          while (true) { if (args.length > 0) throw new IOException(); else break; }
          System.out.println("ende");
        }
      }
    `,
  },
  {
    name: "exceptions: an own exception that nobody catches",
    source: `
      public class Main {
        static class Kaputt extends Exception {
          Kaputt(String m) { super(m); }
          public String getMessage() { return "[" + super.getMessage() + "]"; }
        }
        static void f(int n) throws Kaputt { if (n == 0) throw new Kaputt("tief"); f(n - 1); }
        public static void main(String[] args) throws Exception {
          System.out.println("los");
          f(3);
        }
      }
    `,
    expectException: "Kaputt",
  },
  {
    name: "exceptions: finally runs before a runtime error ends the program",
    source: `
      public class Main {
        public static void main(String[] args) {
          String s = null;
          try { System.out.println(s.length()); } finally { System.out.println("f"); }
        }
      }
    `,
    expectException: "NullPointerException",
  },
  {
    name: "exceptions: a new exception in a catch block ends the program",
    source: `
      public class Main {
        static class Verpackt extends RuntimeException { Verpackt(Throwable t) { super(t); } }
        public static void main(String[] args) {
          try { Integer.parseInt("x"); } catch (NumberFormatException e) { throw new Verpackt(e); } finally { System.out.println("f"); }
        }
      }
    `,
    expectException: "Verpackt",
  },
];

/** `[name, declarations, statements]`: `javac` rejects them, too. */
const EXCEPTION_COMPILE_ERROR_CASES: readonly (readonly [string, string, string])[] = [
  ["a checked exception nobody handles", "", "T.a();"],
  ["a checked exception thrown in finally", "", "try { args = null; } finally { throw new A(); }"],
  ["a checked exception in an initial value", "class X { int i = T.a(); }", ""],
  ["a checked exception of an inherited constructor", "class X { X() throws A { } } class Y extends X { }", ""],
  ["a rethrown exception after an assignment", "", "try { T.a(); } catch (A e) { } try { T.a(); } catch (Exception e) { e = new Exception(); throw e; }"],
  ["a rethrown exception that only an assignment in parentheses sets", "", "try { args = null; } catch (Exception e) { (e) = new Exception(); throw (e); }"],
  ["catch of a checked exception that cannot occur", "", "try { args = null; } catch (A e) { }"],
  ["catch of an exception that only one of two interfaces announces", "interface X { void f() throws A; } interface Y { void f(); } interface Z extends X, Y { }", "Z z = null; try { z.f(); } catch (A e) { }"],
  ["an exception that both interfaces announce", "interface X { void f() throws A; } interface Y { void f() throws A, B; } interface Z extends X, Y { }", "Z z = null; z.f();"],
  ["a subclass exception that both interfaces allow", "interface X { void f() throws A; } interface Y { void f() throws B; } interface Z extends X, Y { }", "Z z = null; z.f();"],
  ["an implementation that announces more than one of its interfaces", "interface X { void f() throws A; } interface Y { void f(); } class Z implements X, Y { public void f() throws A { } }", ""],
  ["clone that announces an exception as its interface but not Object does", "interface X { Object clone() throws A; } class Y implements X { public Object clone() throws A { return this; } }", ""],
  ["the exception of clone in an interface", "interface X { Object clone() throws A; }", "X x = null; x.clone();"],
  ["a final field without a value although another way ends with throw", "class X { final int v; X(int k) { if (k < 0) throw new R(); } }", ""],
  ["a component without a value although another way ends with throw", "record X(int v) { X(int v) { if (v < 0) throw new R(); } }", ""],
  ["a final field without a value behind catch", "class X { final int v; X(int k) { try { if (k < 0) throw new R(); v = k; } catch (R e) { } } }", ""],
  ["throw of ?: with two checked exceptions", "class C extends Exception { }", "throw args == null ? new A() : new C();"],
  ["a cause that is not always an exception", "", 'throw new RuntimeException(args == null ? "a" : new A());'],
  ["catch of a type parameter", "class X<S extends Exception> { void f() { try { T.a(); } catch (S e) { } } }", ""],
  ["catch of a type parameter together with a class", "class X<S extends Exception> { void f() { try { T.a(); } catch (S | RuntimeException e) { } } }", ""],
  ["catch of a type parameter without a bound", "class X<S> { void f() { try { T.a(); } catch (S e) { } } }", ""],
  ["instanceof with a type parameter", "class X<S extends Exception> { boolean f(Exception e) { return e instanceof S; } }", ""],
  ["a pattern with a type parameter", "class X<S extends Exception> { boolean f(Object o) { return o instanceof S s; } }", ""],
  ["instanceof with an array of a type parameter", "class X<S> { boolean f(Object o) { return o instanceof S[]; } }", ""],
  ["new with a type parameter", "class X<S extends Exception> { void f() throws S { throw new S(); } }", ""],
  ["an exception class with a type parameter", "class X<S> extends A { }", ""],
  ["a thrown type parameter nobody handles", "class X<S extends Exception> { S s; void f() { throw s; } }", ""],
  ["catch behind a catch of its superclass", "", "try { T.a(); } catch (A e) { } catch (B e) { }"],
  ["catch of a class inside a type parameter", "class U { static class Sub extends RuntimeException { } } class X<U> { void f() { try { } catch (U.Sub e) { } } }", ""],
  ["throws of a class inside a type parameter", "class U { static class Sub extends RuntimeException { } } class X<U> { void f() throws U.Sub { } }", ""],
  ["multi-catch of related classes", "", "try { T.a(); } catch (A | B e) { }"],
  ["assignment to a multi-catch parameter", "", "try { T.a(); } catch (A | R e) { e = null; }"],
  ["throw of a String", "", 'throw "x";'],
  ["catch of a class that is no exception", "", "try { args = null; } catch (T e) { }"],
  ["throws of a class that is no exception", "class X { void f() throws String { } }", ""],
  ["try alone", "", "try { args = null; }"],
  ["a statement behind throw", "", "throw new R(); args = null;"],
  ["a statement behind a try that always throws", "", "try { throw new R(); } finally { args = null; } args = null;"],
  ["break behind throw", "", "switch (args.length) { case 0: throw new R(); break; default: }"],
  ["missing return behind catch", "class X { int f() { try { return 1; } catch (R e) { } } }", ""],
  ["throws the overridden method does not have", "class X { void f() { } } class Y extends X { void f() throws A { } }", ""],
  ["throws the interface does not have", "interface X { void f(); } class Y implements X { public void f() throws A { } }", ""],
  ["throws the hidden static method does not have", "class X { static void f() { } } class Y extends X { static void f() throws A { } }", ""],
  ["throws at toString()", 'class X { public String toString() throws A { return ""; } }', ""],
  ["throws at equals()", "class X { public boolean equals(Object o) throws A { return true; } }", ""],
  ["throws at hashCode()", "class X { public int hashCode() throws A { return 1; } }", ""],
  ["throws at toString() of an interface", "interface X { String toString() throws A; }", ""],
  ["throws an inherited method has and the interface does not", "interface I { void m(); } class S { public void m() throws A { } } class Y extends S implements I { }", ""],
  ["throws only some constructors have", "class X { int i = T.a(); X() throws A { } X(int j) { } }", ""],
  ["throws too narrow in one constructor", "class X { int i = T.a(); X() throws B { } X(int j) throws A { } }", ""],
  ["a checked exception and a finally that may end", "", "for (;;) { try { T.a(); } finally { if (args == null) break; } }"],
  ["a statement behind throw and continue", "", "for (;;) { if (args == null) throw new R(); else continue; args = null; }"],
  ["throws at the constructor of a record with all components", "record P(int x) { P(int x) throws A { this.x = x; } }", ""],
  ["throws of an unchecked exception at that constructor", "record P(int x, String s) { P(int y, String t) throws R { x = y; s = t; } }", ""],
  ["throws at the method of a record that returns a component", "record P(int x) { public int x() throws R { return x; } }", ""],
  ["throws at the short constructor of a record", "record P(int x) { P throws A { } }", ""],
  ["catch of a class that is not in the named one", "", "try { args = null; } catch (T.R e) { }"],
  ["catch of a library class in the wrong package", "", "try { args = null; } catch (java.util.IllegalStateException e) { }"],
  ["a generic exception class", "class G<E> extends Exception { }", ""],
  ["a static block that always throws", "class X { static { throw new R(); } }", ""],
  ["a catch parameter with a name in use", "", "int e = 1; try { args = null; } catch (R e) { }"],
  ["a catch parameter behind its block", "", "try { args = null; } catch (R e) { } System.out.println(e);"],
];

const EXCEPTION_DECLARATIONS =
  "class A extends Exception { } class B extends A { } class R extends RuntimeException { } " +
  "class T { static int a() throws A { return 1; } }";

const LANGUAGE_DIFFERENTIAL_CASES: readonly DifferentialCase[] = [
  ...[...LANGUAGE_CASES, ...EXCEPTION_CASES].map(({ source, ...rest }) => ({
    ...rest,
    files: [{ name: "Main.java", source }],
    withLibrary: true,
  })),
  ...EXCEPTION_COMPILE_ERROR_CASES.map(([name, declarations, statements]) => ({
    name: `exceptions: ${name} does not compile`,
    files: [
      {
        name: "Main.java",
        source: `${EXCEPTION_DECLARATIONS} ${declarations} public class Main { public static void main(String[] args) { ${statements} } }`,
      },
    ],
    expectCompileError: true,
    withLibrary: true,
  })),
  ...[
    ...LANGUAGE_COMPILE_ERROR_CASES,
    ...STRUCTURE_ERROR_CASES.map(([declarations, statements]) => [`${declarations} ${statements}`.trim(), declarations, statements] as const),
  ].map(([name, declarations, statements]) => ({
    name: `${name} does not compile`,
    files: [
      {
        name: "Main.java",
        source: `${declarations} public class Main { public static void main(String[] args) { ${statements} } }`,
      },
    ],
    expectCompileError: true,
  })),
];

/** Programs about boxing, generics and loops over lists, one file for each. */
const PROGRAM_DIR = join(dirname(fileURLToPath(import.meta.url)), "oracle-cases");
const PROGRAMS_WITH_EXCEPTION: Readonly<Record<string, string>> = {
  "list-changed-in-loop": "ConcurrentModificationException",
};

const PROGRAM_CASES: readonly DifferentialCase[] = readdirSync(PROGRAM_DIR)
  .sort()
  .map((file) => {
    const name = file.replace(/\.java$/, "");
    const exception = PROGRAMS_WITH_EXCEPTION[name];
    return {
      name: `program: ${name}`,
      files: [{ name: "Main.java", source: readFileSync(join(PROGRAM_DIR, file), "utf8") }],
      withLibrary: true,
      ...(exception === undefined ? {} : { expectException: exception }),
    };
  });

/** Statements with functions that neither Java nor the workshop accept. */
const FUNCTION_COMPILE_ERRORS: readonly string[] = [
  'Source<? extends Object> s = () -> "x"; Number n = s.get();',
  'Source<? super Object> s = () -> "x"; Number n = s.get();',
  "Source<? super Number> s = () -> 1; Source<? super Object> t = null;",
  'Pair<Number, ? extends Object> p = n -> "x"; Number n = p.other(1);',
  'Pair<Number, ? super Object> p = n -> "x"; Number n = p.other(1);',
  "Pair<? extends Number, ? extends Integer> p = null;",
  'fixed((Integer a) -> "x");',
  "sorted(Comparator.naturalOrder());",
  "sorted(Comparator.nullsFirst(Comparator.reverseOrder()));",
  "sorted(last(Comparator.naturalOrder(), Comparator.naturalOrder()));",
  "Comparator<Integer> c = last(null, Comparator.comparing(ArrayList<String>::size));",
  "Comparator<Integer> c = Comparator.nullsFirst(Comparator.comparing((ArrayList<String> l) -> l.size()));",
  "Function<Integer, ?> f = wrap(wrap(Map.Entry<String, Integer>::getKey));",
  'fixed((Integer a, String b) -> "x");',
  "open((String a) -> a.length());",
  "BiFunction<int[], Integer, Integer> f = (int... a, Integer b) -> 1;",
  "BiConsumer<Statics, String> f = new Statics()::many;",
  "Function<Integer, Integer> f = new Statics()::one;",
  "IntUnaryOperator f = (long a) -> 1;",
  "IntUnaryOperator f = (a, b) -> a;",
  "IntUnaryOperator f = a -> { };",
  "IntUnaryOperator f = a -> { if (a > 0) return a; };",
  "IntUnaryOperator f = a -> 1L;",
  "Two t = () -> { };",
  "Same g = x -> x;",
  "Abs a = x -> x;",
  "Object o = () -> 1;",
  "var v = () -> 1;",
  "take(() -> 1);",
  "over(s -> s.length());",
  "int i = 5; IntUnaryOperator f = i -> i;",
  "IntUnaryOperator f = a -> { int a = 1; return a; };",
  "IntUnaryOperator f = a -> f.applyAsInt(a);",
  "IntUnaryOperator f = a -> field;",
  "IntUnaryOperator f = a -> this.field;",
  "int i = 1; Runnable r = () -> i++;",
  "int i = 1; Runnable r = () -> take(i); i = 2;",
  "int i; Runnable r = () -> take(i);",
  "for (int i = 0; i < 3; i++) { Runnable r = () -> take(i); }",
  "Runnable r = () -> 5;",
  "Runnable r = () -> { return 5; };",
  "Supplier<Integer> s = () -> System.out.println();",
  "Supplier<Long> s = () -> 5;",
  "Function<String, Long> f = String::length;",
  "Function<Object, Integer> f = String::length;",
  "Supplier<P> f = P::new;",
  "Function<P, Integer> f = new P(1)::st;",
  "Supplier<Abs> f = Abs::new;",
  "Function<Integer, String> f = Integer::toString;",
  "Comparator<Integer> c = (a, b) -> a > b;",
  "Runnable r = this::toString;",
  "int x = () -> 5;",
  "Runnable r = () -> open();",
  "Runnable r = Main::open;",
  'Runnable r = () -> { throw new Exception("x"); };',
  "new ArrayList<String>().forEach(s -> s.length);",
  "new ArrayList<String>().removeIf(s -> s.length());",
  "new ArrayList<String>().sort(Comparator.comparing(s -> s.length()).reversed());",
  "new ArrayList<P>().sort(Comparator.naturalOrder());",
  "ArrayList<Integer> l = new ArrayList<>(); l.sort(Comparator.comparing(String::length));",
  "ArrayList<Object> l = new ArrayList<>(); l.replaceAll(String::length);",
  // What a function takes has to fit the interface.
  "Consumer<?> c = (int x) -> { };",
  "ArrayList<Integer> l = new ArrayList<>(); l.forEach((int x) -> { });",
  "ArrayList<Integer> l = new ArrayList<>(); l.forEach((String x) -> { });",
  "Consumer<? extends Number> c = (String x) -> { };",
  "unclear((String s) -> { });",
  "IntBinaryOperator f = (var a, b) -> a;",
  "IntBinaryOperator f = (var a, int b) -> a;",
  "Function<int[], Integer> f = (var a[]) -> 1;",
  "Function<int[], Integer> f = (var... a) -> 1;",
  "Runnable r = System.out::println; Supplier<String> s = System.out::println;",
  "both(System.out::println);",
  "Function<String, Integer> f = String::substring;",
  "BiFunction<Integer, Integer, int[]> f = int[]::new;",
  "Supplier<int[]> f = int[]::new;",
  "Function<String, int[]> f = int[]::new;",
  "IntFunction<ArrayList<String>[]> f = ArrayList<String>[]::new;",
  "ArrayList<String>[] a = {new ArrayList<String>()};",
  "Function<Integer, Integer>[] a = {x -> x};",
  "int x; while (true) { try { break; } finally { x = 1; } } Runnable r = () -> take(x);",
  // Nobody knows which type `?` stands for.
  "ArrayList<? extends Number> l = new ArrayList<Integer>(); l.replaceAll(n -> 1.5);",
  "ArrayList<? extends Number> l = new ArrayList<Integer>(); l.replaceAll((Number n) -> n);",
  "ArrayList<? extends Number> l = new ArrayList<Integer>(); l.replaceAll(n -> { Number m = n; return m; });",
  "ArrayList<? extends Number> l = new ArrayList<Integer>(); l.replaceAll(n -> l.get(0));",
  "ArrayList<? extends Number> l = new ArrayList<Integer>(); UnaryOperator<Number> f = n -> 1.5; l.replaceAll(f);",
  "ArrayList<? extends String> l = new ArrayList<String>(); l.replaceAll(String::trim);",
  "ArrayList<? extends Number> l = new ArrayList<Integer>(); l.forEach(n -> { n = 1.5; });",
  "ArrayList<? extends Number> l = new ArrayList<Integer>(); change(l, n -> 1.5);",
  "ArrayList<? extends Number> l = new ArrayList<Integer>(); ArrayList<? extends Number> m = new ArrayList<Double>(); mix(l, m);",
  "ArrayList<? super Integer> l = new ArrayList<Object>(); l.forEach((Integer n) -> { });",
  "ArrayList<? super Integer> l = new ArrayList<Object>(); l.forEach(n -> { int m = n; });",
  "ArrayList<? super Integer> l = new ArrayList<Object>(); Comparator<Integer> c = (a, b) -> 0; l.sort(c);",
  "ArrayList<? super Integer> l = new ArrayList<Object>(); l.replaceAll(n -> 1.5);",
  "ArrayList<? super Runnable> l = new ArrayList<Object>(); l.add(() -> { });",
  "HashMap<String, ? extends Number> m = new HashMap<String, Integer>(); m.compute(\"a\", (k, v) -> 1.5);",
  "HashMap<String, ? extends Number> m = new HashMap<String, Integer>(); m.getOrDefault(\"a\", 1.5);",
  "Function<? super Integer, ?> f = x -> x; f.compose((String s) -> \"a\");",
  "Predicate<? super String> p = x -> true; Predicate<String> q = x -> true; p.and(q);",
  "Holder<? extends Number> h = new Holder<Integer>(); h.value = 1.5;",
  "Holder<? extends Number> h = new Holder<Integer>(); h.copy(new Holder<Number>());",
  "Holder<? extends Number> h = new Holder<Integer>(); h.copy(h);",
  "Ranked<?> r = null; r.best.compareTo(\"a\");",
  "ArrayList<Holder<Integer>> l = new ArrayList<>(); Iterable<? extends Holder<? extends Number>> m = l; m.forEach(h -> { h.value = 1.5; });",
  "Pair<Number, ?> p = n -> 1;",
  // Orders that are built from other orders: Java does not look at what follows.
  "new ArrayList<String>().sort(Comparator.naturalOrder().reversed());",
  "new ArrayList<String>().sort(Comparator.nullsFirst(Comparator.comparing(s -> s.length())).reversed());",
  "new ArrayList<String>().sort(Comparator.nullsLast(Comparator.comparing(Integer::intValue)));",
  "ArrayList<P> l = new ArrayList<>(); l.sort(Comparator.nullsFirst(Comparator.comparing(P::x)).thenComparing(String::length));",
  "var c = Comparator.nullsFirst(Comparator.comparing(P::x)); Comparator<String> d = c;",
  "BinaryOperator.minBy(Comparator.comparing(String::length)).apply(1, 2);",
  "BinaryOperator.maxBy(Comparator.comparing(s -> s.length())).apply(\"a\", \"b\");",
  "Comparator<Object> c = Comparator.comparing(String::length);",
  "Comparator<P> c = Comparator.comparing(p -> p);",
  // What a lambda returns decides between the methods, also if it is a call with a limit.
  "natural(() -> Comparator.naturalOrder());",
  // Type arguments behind `::` do not help Java to choose, although only one method would fit.
  "order(Comparator::<String>naturalOrder);",
  "var c = Comparator.comparing(Holder::<String>first);",
  "Comparator<Dog> d = null; var c = last(d, Comparator.comparing(Animal::name)); c.compare(new Dog(), new Dog());",
  "Comparator<Animal> a = null; var c = last(a, Comparator.comparing(Dog::name)); c.compare(new Dog(), new Dog());",
  "Comparator<Animal> a = null; Comparator<Dog> c = last(a, Comparator.comparing(Dog::name));",
  "Function<Dog, Integer> d = null; Function<String, Integer> l = null; var f = last(d, l.compose(Animal::name)); f.apply(new Dog());",
  "Function<String, Integer> l = null; Function<Object, Integer> f = l.compose(Animal::name);",
  "Function<String, Integer> l = null; Function<Dog, Number> f = l.compose(Animal::name);",
  "Function<String, String> f = null; var g = last(f, Function.identity()); g.apply(\"a\");",
  'var l = last(new ArrayList<String>(), new ArrayList<>()); l.add("x");',
  "ArrayList<Dog> l = null; ArrayList<Animal> m = all(l, Function.identity());",
  "ArrayList<Dog> l = null; all(l, UnaryOperator.identity()).add(new Animal());",
  "var f = wrap((Holder<? extends String> h) -> h.value); Function<Holder<? extends String>, String> g = f;",
  "Holder<? extends String> h = null; run(h, x -> x).copy(new Holder<String>());",
  'Holder<? extends String> h = null; var l = all(new ArrayList<Integer>(), n -> h.value); l.add("x");',
  "ArrayList<Dog> l = null; l.sort(Comparator.comparing(wrap(d -> d.name()), Comparator.naturalOrder()));",
  "Comparator<String> c = Comparator.comparing(Function.identity(), Comparator.reverseOrder());",
  "ArrayList<Dog> l = null; l.sort(Comparator.comparing(Dog::name).thenComparing(Function.identity(), Comparator.naturalOrder()));",
  "Comparator<Dog> d = null; last(d, Comparator.comparing(Animal::name)).compare(new Dog(), new Dog());",
  "last(new ArrayList<Integer>(), new ArrayList<>()).add(1);",
  "Supplier<ArrayList<String>> s = ArrayList::<String>new;",
  "Supplier<ArrayList<String>> s = ArrayList::<NoSuchType>new;",
  "Supplier<ArrayList<String>> s = ArrayList::<int>new;",
  "Supplier<ArrayList<String>> s = ArrayList<String>::<NoSuchType>new;",
  "Supplier<ArrayList<String>> s = ArrayList<String>::<int>new;",
  "Supplier<Holder> s = Holder::<String>new;",
  "Supplier<Statics> s = Statics::<NoSuchType>new;",
  "Supplier<Statics> s = Statics::<int>new;",
  "IntFunction<int[]> s = int[]::<NoSuchType>new;",
  "Function<String, Integer> s = String::<NoSuchType>length;",
  "Function<String, Integer> s = String::<int>length;",
  "Function<String, Integer> s = String::<HashMap<String>>length;",
  "Supplier<Object> s = Source<String>::toString;",
  "Supplier<Object> s = Ranked<Object>::new;",
  "Supplier<Object> s = HashMap<String>::new;",
];

/** Classes with functions that neither Java nor the workshop accept, because of when their code runs. */
const FUNCTION_PLACE_ERRORS: readonly string[] = [
  "class D extends Base { int f = 1; D() { super(() -> System.out.println(f)); } }",
  "class D extends Base { D() { super(() -> m(), 1); } }",
  "class D extends Base { D() { super(this::m, 1); } }",
  "class D extends Base { D() { super(super::m, 1); } }",
  "class D extends Base { int f = 1; D(Runnable p) { super(p); } D() { this(() -> { f = 2; }); } }",
  "class D { final int f; D() { super(); Runnable r = () -> System.out.println(f); f = 1; } }",
  "class D { final int f; D() { Runnable r = () -> { f = 1; }; } }",
  "class D { final int f; { Runnable r = () -> { int f = 1; f = 2; }; } }",
  "class D { Supplier<Integer> r = () -> x; int x = 1; }",
  "class D { Runnable r = () -> { x += 3; }; int x = 1; }",
  "class D { static Supplier<Integer> r = () -> x; static int x = 1; }",
  "class D { Runnable r = () -> r.run(); }",
  "enum D { A; static int n = 1; Supplier<Integer> s = () -> n; }",
  "enum D { A; static int n = 1; Supplier<Integer> s; D() { s = () -> D.n; } }",
  "enum D { A(() -> B.s.get()), B(() -> 1); Supplier<Integer> s; D(Supplier<Integer> s) { this.s = s; } }",
  "record D(int x) { D { x = 1; Runnable r = () -> System.out.println(x); } }",
];

/** A larger and a smaller value of each simple type. */
const VALUES_BY_TYPE: Readonly<Record<PrimitiveName, readonly [high: string, low: string]>> = {
  byte: ["(byte) 100", "(byte) -7"],
  short: ["(short) 30000", "(short) -7"],
  int: ["1000", "-7"],
  long: ["5000000000L", "-7L"],
  double: ["2.5", "-7.0"],
  char: ["'x'", "'7'"],
  boolean: ["true", "false"],
};

/** Goes through everything that depends on the type, so that no table misses one. */
function everyUseOf(type: PrimitiveName): string {
  const [high, low] = VALUES_BY_TYPE[type];
  const wrapper = typeToString(WRAPPER_TYPES[type]);
  const isNumber = type !== "boolean";
  return `import java.util.ArrayList;
import java.util.HashMap;
public class Main {
  static ${type} vorgabe; ${wrapper} leer; final ${type}[] feld = new ${type}[2];
  record R(${type} x, ${wrapper} y) { }
  static class Box<T> { T v; Box(T v) { this.v = v; } T get() { return v; } }
  static <T> T id(T x) { return x; }
  static <T extends ${wrapper}> T eng(T x) { return x; }
  static <T extends Comparable<T>> T max(T x, T y) { return x.compareTo(y) >= 0 ? x : y; }
  static String art(${type} x) { return "einfach"; }
  static String art(Object x) { return "Objekt"; }
  static int zahl(${type}... xs) { int n = 0; for (${type} x : xs) n += x == ${high} ? 1 : 10; return n; }
  static ${type} raus(${wrapper} x) { return x; }
  public static void main(String[] args) {
    ${type} a = ${high}, b = ${low}; ${wrapper} A = a, B = ${low}, N = null;
    System.out.println("${type} " + vorgabe + new Main().leer + new Main().feld[1] + a + A + b + B + N);
    System.out.println(A.equals(a) + " " + A.equals("x") + (A == a) + (a == A) + (B == b) + A.hashCode() + " " + A.compareTo(B) + " " + ${wrapper}.compare(a, b) + ${wrapper}.valueOf(a) + ${wrapper}.toString(b));
    ${type}[] f = { a, B }; ${wrapper}[] F = { a, B }; ${type}[][] ff = { f, { b } }; F[1] = f[0]; f[1] = F[0];
    System.out.println(f[1] + " " + F[1] + ff[1][0] + ff[0].length + (f == ff[0]));
    ArrayList<${wrapper}> l = new ArrayList<>(); l.add(a); l.add(B); l.set(1, a); l.add(b);
    for (${type} x : l) System.out.print(x + ";"); for (${wrapper} x : f) System.out.print(x + ";"); for (Object x : l) System.out.print(x);
    System.out.println(l + " " + l.contains(a) + l.indexOf(b) + l.get(0).equals(l.get(1)));
    HashMap<${wrapper}, ${wrapper}> m = new HashMap<>(); m.put(a, b); m.put(A, A); System.out.println(m + " " + m.get(a) + m.containsKey(B));
    R r = new R(a, b); System.out.println(r + " " + r.equals(new R(A, B)) + r.equals(new R(b, a)) + r.hashCode() + r.x() + r.y());
    System.out.println(new Box<>(a).get() + " " + new Box<${wrapper}>(B).v + id(a) + eng(B) + max(a, b) + art(a) + art(A) + art((Object) a) + zahl() + zahl(a) + zahl(a, B, b));
    boolean q = l.size() == 3; ${type} t = q ? A : b; ${wrapper} T = q ? b : A; Object o = q ? a : "s"; Object o2 = q ? A : b;
    System.out.println(t + " " + T + o + o2 + (o instanceof ${wrapper}) + (o2 instanceof ${wrapper}) + (${type}) o + ((${wrapper}) o2) + raus(A));
${isNumber ? `    ${type} z = a; z++; z += 3; z -= 1; z *= 2; z /= 3; --z; ${wrapper} Z = b; Z++; Z = (${type}) (Z + 1); System.out.println(z + " " + Z + (a + B) + (-A) + (A > b) + (a % 3) + (int) a + (long) a + (double) a + (char) a + (byte) a + (short) a);`
: `    ${type} z = a; z &= b; z |= a; z ^= a; System.out.println(z + " " + (A && !B) + (A & b) + (A ^ B));`}
${isNumber && type !== "char" ? `    System.out.println(A.intValue() + " " + A.longValue() + A.doubleValue() + A.byteValue() + A.shortValue() + ${wrapper}.parse${type === "int" ? "Int" : wrapper}("12") + ${wrapper}.valueOf("-5"));` : ""}
${type === "boolean" ? "" : `    System.out.println(${wrapper}.MIN_VALUE + " " + ${wrapper}.MAX_VALUE);`}
${["byte", "short", "int", "char"].includes(type) ? `    switch (a) { case ${low}: System.out.println("b"); break; case ${high}: System.out.println("a"); } System.out.println(switch (B) { case ${low} -> 1; default -> 2; }); final ${type} K = ${high}; switch (A) { case K: System.out.println("K"); }` : ""}
    try { a = N; } catch (NullPointerException e) { System.out.println(e.getMessage()); }
    try { a = raus(null); } catch (NullPointerException e) { System.out.println(e.getMessage()); }
    try { a = l.get(0) == null ? a : m.get(${low}); } catch (NullPointerException e) { System.out.println(e.getMessage()); }
    Object[] alle = { a, A, f, F, ff, new ${wrapper}[1][1] };
    for (Object x : alle) try { String s = (String) x; } catch (ClassCastException e) { System.out.println(e.getMessage()); }
    Object s = "s";
    try { System.out.println((${type}) s); } catch (ClassCastException e) { System.out.println(e.getMessage()); }
    try { System.out.println((${wrapper}) s); } catch (ClassCastException e) { System.out.println(e.getMessage()); }
    try { System.out.println((${type}[]) s); } catch (ClassCastException e) { System.out.println(e.getMessage()); }
    try { System.out.println((${wrapper}[]) s); } catch (ClassCastException e) { System.out.println(e.getMessage()); }
    try { System.out.println((${type}[][]) s); } catch (ClassCastException e) { System.out.println(e.getMessage()); }
    try { System.out.println((${type}[]) (Object) F); } catch (ClassCastException e) { System.out.println(e.getMessage()); }
    try { f[2] = a; } catch (ArrayIndexOutOfBoundsException e) { System.out.println(e.getMessage()); }
    try { f = null; ${isNumber ? "f[0]++" : "f[0] = true"}; } catch (NullPointerException e) { System.out.println(e.getMessage()); }
  }
}`;
}

const TYPE_CASES: readonly DifferentialCase[] = (Object.keys(VALUES_BY_TYPE) as PrimitiveName[]).map((type) => ({
  name: `every use of ${type}`,
  files: [{ name: "Main.java", source: everyUseOf(type) }],
  withLibrary: true,
}));

const CONSTANTS_ACROSS_FILES: DifferentialCase = {
  name: "constants in other files",
  files: [
    {
      name: "Main.java",
      source: `public class Main {
  static final int A = 9;
  public static void main(String[] args) {
    byte b = Other.B; short s = Other.C; char c = Other.B; Byte d = Other.D;
    switch (b) { case Other.B: System.out.println("B"); break; case Other.A: System.out.println("A"); }
    System.out.println(b + s + d + (int) c);
  }
}`,
    },
    {
      name: "Other.java",
      source: `public class Other {
  public static final int A = 5;
  public static final int B = A + 1;
  static final int C = Third.Z * B;
  static final byte D = Main.A;
}`,
    },
    { name: "Third.java", source: `class Third { static final int Z = (int) 3L; }` },
  ],
};

/** Java folds a constant wherever it is declared, so also before its class is checked. */
const CONSTANTS_OF_LATER_CLASSES: DifferentialCase = {
  name: "constants of later classes",
  files: [
    {
      name: "Main.java",
      source: `class A {
  static String s = "" + (true ? 'a' : B.Y) + switch (1) { case 1 -> 'a'; default -> B.Y; };
  static int x = switch (65) { case B.Y -> 1; default -> 2; };
  static byte b = B.Y;
  static { boolean q = true; s += (q ? 'a' : B.X) + "" + (q ? B.Z : 'c'); }
}
public class Main {
  int x = switch (1) { case ONE -> 1; default -> 2; };
  static final int ONE = 1;
  public static void main(String[] args) {
    final int cycle = Left.L;
    System.out.println(A.s + A.x + A.b + new Main().x + cycle);
  }
}
class B { static final int Y = 65, X = C.V - 1; static final char Z = 'z'; }
class C { static final short V = 66; }
class Left { static final int L = Right.R; }
class Right { static final int R = Left.L; }`,
    },
  ],
};

/** Names of library classes a program may use for its own ones. An own `List` is missing: it also replaces the one the exam classes use. */
const LIBRARY_NAMES = [
  "Number", "Byte", "Short", "Long", "Character", "Boolean", "CharSequence", "StringBuilder", "StringBuffer", "IO", "PrintStream",
  "Comparable", "Iterable", "Iterator", "Collection", "Set", "Map", "Entry", "ArrayList", "HashMap", "Scanner", "Random", "Locale",
  "Queue", "Stack", "Throwable", "Exception", "RuntimeException", "Error", "ArithmeticException", "Record", "Enum",
];
const VALUE_CLASSES = ["Number", "Byte", "Short", "Integer", "Long", "Double", "Character", "Boolean", "Comparable", "String"];

/** An own class of this name is never the one of the library: neither for values in objects nor for types. */
function programWithOwn(name: string): string {
  const others = VALUE_CLASSES.filter((other) => other !== name);
  return `public class Main {
  static String f(Object x) { return "Object "; }
  static String f(${name} x) { return "eigen" + x.wert + " "; }
  static String g(${name} x) { return "eigen "; }
  static String g(double x) { return "double "; }
  static String g(Object... x) { return "mehrere "; }
  static <T extends ${name}> int wert(T x) { ${name} same = x; return same.wert; }
  static <T> T id(T x) { return x; }
  static <T> T[] make(T... xs) { return xs; }
  static <T> T any(Object x) { return (T) x; }
  public static void main(String[] args) {
    ${name} own = new ${name}(9);
    Object[] all = { (byte) 1, (short) 2, 3, 4L, 'c', true, 2.5, "s", own };
    for (Object x : all) {
      System.out.print((x instanceof ${name}) + " " + (x == own ? "eigen" : x));
      ${others.map((other) => `System.out.print(x instanceof ${other} ? " ${other}" : "");`).join("\n      ")}
      try { ${name} y = (${name}) x; System.out.print(" cast" + y.wert); } catch (ClassCastException e) { System.out.print(" kein cast"); }
      try { ${name} y = any(x); System.out.println(" " + y.wert); } catch (ClassCastException e) { System.out.println(" falsche Klasse"); }
    }
    System.out.println(f((byte) 1) + f((short) 2) + f(3) + f(4L) + f('c') + f(true) + f(2.5) + f("s") + f(own) + f(all[8]));
    System.out.println(g((byte) 1) + g((short) 2) + g(3) + g(4L) + g('c') + g(true) + g(2.5) + g("s") + g(own) + g(all[8]) + g());
    System.out.println(wert(own) + id(own).wert + make(own, null).length + " " + id(4L) + id('c') + id(true) + make(4L, 'c').length);
    ${name}[] field = { own, new ${name}(2) }; ${name}[][] fields = { field };
    Object array = make(4L), chars = make('c'), bools = make(true), bytes = make((byte) 1), shorts = make((short) 1), ints = make(1);
    for (Object x : new Object[] { field, fields, array, chars, bools, bytes, shorts, ints })
      System.out.print((x instanceof ${name}[]) + " " + (x instanceof ${name}[][]) + " " + (x instanceof Object[]) + "; ");
    System.out.println(fields[0][1].wert + field.length);
    ${name === "Number" ? "" : 'Number n = 4L, m = (byte) 1, o = (short) 2, p = 3; System.out.println(n + " " + m + o + p.doubleValue() + n.intValue());'}
    ${name === "Comparable" ? "" : 'Comparable<?> c = 4L, d = \'c\', e = true, h = (short) 2; System.out.println(c + " " + d + e + h);'}
    ${name === "Long" ? "" : 'Long l = 4L; long k = l + l; System.out.println(k + " " + l.equals(4L) + Long.valueOf(5));'}
    ${name === "Character" ? "" : 'Character z = \'c\'; System.out.println(z + " " + Character.isLetter(z) + z.compareTo(\'d\'));'}
    ${name === "Boolean" ? "" : 'Boolean b = true; System.out.println(b + " " + (b ? 1 : 2) + Boolean.parseBoolean("true"));'}
    Object mixed = args.length == 0 ? 4L : 'c', chosen = args.length == 0 ? 1 : true;
    System.out.println(mixed + " " + chosen + (all[3] == all[4]) + all[3].equals(4L) + all[4].equals('c') + all[5].hashCode());
  }
}
class ${name} { int wert = 1; ${name}(int wert) { this.wert = wert; } }`;
}

const OWN_NAME_CASES: readonly DifferentialCase[] = LIBRARY_NAMES.map((name) => ({
  name: `own class ${name}`,
  files: [{ name: "Main.java", source: programWithOwn(name) }],
  withLibrary: true,
}));

/** `[own class, a value Java puts into the library class of that name]` */
const VALUES_IN_OWN_CLASSES = [
  ["Number", "42"], ["Number", "4L"], ["Number", "2.5"], ["Byte", "(byte) 1"], ["Short", "(short) 1"], ["Long", "4L"],
  ["Character", "'c'"], ["Boolean", "true"], ["Comparable", "42"], ["Comparable", '"s"'],
] as const;

const GENERICS_COMPILE_ERROR_CASES: readonly (readonly [name: string, source: string])[] = [
  ["an int in a Long", `public class Main { public static void main(String[] args) { Long x = 5; } }`],
  ["another element type behind new", `import java.util.*; public class Main { public static void main(String[] args) { ArrayList<Integer> x = new ArrayList<String>(); } }`],
  ["a list of strings as a list of objects", `import java.util.*; public class Main { static void f(ArrayList<Object> l) { } public static void main(String[] args) { f(new ArrayList<String>()); } }`],
  ["adding to a list of unknown elements", `import java.util.*; public class Main { static void f(ArrayList<?> l) { l.add("x"); } public static void main(String[] args) { } }`],
  ["a type parameter bound that does not fit", `import java.util.*; public class Main { static <T extends Comparable<T>> T m(T a, T b) { return a; } public static void main(String[] args) { m(new Main(), new Main()); } }`],
  ["different types for one bounded parameter", `import java.util.*; public class Main { static <T extends Comparable<T>> T m(T a, T b) { return a; } public static void main(String[] args) { m(1, "a"); } }`],
  ["a loop over a String", `public class Main { public static void main(String[] args) { for (String s : "abc") { } } }`],
  ["a loop variable of the wrong type", `import java.util.*; public class Main { public static void main(String[] args) { ArrayList<String> l = new ArrayList<>(); for (int s : l) { } } }`],
  ["== between Integer and Long", `public class Main { public static void main(String[] args) { Integer a = 5; Long b = 5L; System.out.println(a == b); } }`],
  ["a generic result of the wrong type", `public class Main { static <T> T f(T t) { return t; } public static void main(String[] args) { String s = f(5); } }`],
  ["a conditional with one branch that does not fit", `public class Main { public static void main(String[] args) { boolean b = true; String s = b ? "a" : 1; } }`],
  ["overloads that only boxing tells apart", `public class Main { static void f(Integer a, long b) { } static void f(long a, Integer b) { } public static void main(String[] args) { f(1, 2); } }`],
  ["a type argument outside of its bound", `class A<T extends Number> { } public class Main { public static void main(String[] args) { A<String> a = null; } }`],
  ["compareTo twice after erasure", `class S implements Comparable<S> { public int compareTo(Object o) { return 1; } public int compareTo(S o) { return 1; } } public class Main { public static void main(String[] args) { } }`],
  ["Comparable without compareTo", `class S implements Comparable<S> { } public class Main { public static void main(String[] args) { } }`],
  ["a type argument without compareTo", `class S { } class B<T extends Comparable<T>> { } public class Main { public static void main(String[] args) { B<S> b = new B<>(); } }`],
  ["a T used as an int", `public class Main { static <T> void f(T t) { int x = t; t.foo(); } public static void main(String[] args) { } }`],
  ["a T compared with <", `public class Main { static <T> void f(T a, T b) { System.out.println(a < b); } public static void main(String[] args) { } }`],
  ["the T of a class in static code", `public class Main<T> { static T x; static T f() { return null; } public static void main(String[] args) { T t = null; } }`],
  ["new T", `public class Main { static <T> T[] f() { return new T[3]; } static <T> T g() { return new T(); } public static void main(String[] args) { } }`],
  ["instanceof T", `public class Main { static <T> boolean f(Object o) { return o instanceof T; } public static void main(String[] args) { } }`],
  ["an iterator of other elements", `import java.util.*; class K implements Iterable<String> { public Iterator<Integer> iterator() { return null; } } public class Main { public static void main(String[] args) { } }`],
  ["int as a type argument", `import java.util.*; public class Main { public static void main(String[] args) { ArrayList<int> l = new ArrayList<>(); } }`],
  ["values of any number that are not last", `public class Main { static void f(int... a, int b) { } public static void main(String[] args) { } }`],
  ["numbers of the wrong size in wrappers", `public class Main { public static void main(String[] args) { Double d = 1; Character c = 1000000; Boolean b = 1; double e = "x"; } }`],
  ["an override that only fits after erasure", `class A<T> { void f(T t) { } } class S extends A<String> { void f(Object o) { } } class U<X> extends A<X> { void f(Object o) { } } public class Main { public static void main(String[] args) { } }`],
  ["an int calculation in a byte", `public class Main { public static void main(String[] args) { byte b = 1; b = b + 1; } }`],
  ["a constant too large for a byte", `public class Main { public static void main(String[] args) { byte b = 128; } }`],
  ["a short in a char", `public class Main { public static void main(String[] args) { short s = 1; char c = s; } }`],
  ["a char in a short", `public class Main { public static void main(String[] args) { char c = 'a'; c++; short s = c; } }`],
  ["a byte in an Integer", `public class Main { public static void main(String[] args) { byte b = 1; Integer i = b; } }`],
  ["a byte[] as an int[]", `public class Main { public static void main(String[] args) { int[] a = new byte[1]; } }`],
  ["a case label too large for a byte", `public class Main { public static void main(String[] args) { byte b = 1; switch (b) { case 200: } } }`],
  ["constants that name each other", `public class Main { static final int A = Main.B; static final int B = Main.A; public static void main(String[] args) { byte x = A; } }`],
  ["a constant made of itself", `public class Main { static final int A = Main.A + 1; public static void main(String[] args) { byte x = A; } }`],
  ["a field of an object is no constant", `public class Main { public static void main(String[] args) { Z z = new Z(); byte b = z.A; } } class Z { static final int A = 5; }`],
  ["a field of this is no constant", `public class Main { final int A = 5; void f() { byte b = this.A; } public static void main(String[] args) {  } }`],
  ["a wrapper is no constant", `public class Main { static final Integer A = 5; public static void main(String[] args) { byte b = A; } }`],
  ["a long constant in a byte", `public class Main { public static void main(String[] args) { final long L = 5; byte b = L; } }`],
  ["a constant conditional that does not fit", `public class Main { public static void main(String[] args) { byte b = false ? 1 : 300; } }`],
  ["a conditional that is no constant", `public class Main { public static void main(String[] args) { boolean q = true; byte b = q ? 1 : 2; } }`],
  ["a number as a String", `public class Main { static <T extends Number> T number() { return null; } public static void main(String[] args) { String s = number(); } }`],
  ["a number cast to a String", `public class Main { static <T extends Number> T number() { return null; } public static void main(String[] args) { String s = (String) number(); } }`],
  ["a number as an unrelated class", `public class Main { static <T extends Number> T number() { return null; } public static void main(String[] args) { Z z = number(); } } class Z { }`],
  ["a Comparable of other objects", `public class Main { static <T extends Integer> T whole() { return null; } public static void main(String[] args) { Comparable<String> x = whole(); } }`],
  ["an array of numbers as texts", `public class Main { static <T extends Number> T[] numbers() { return null; } public static void main(String[] args) { String[] a = numbers(); } }`],
  ["too many type arguments of a call", `public class Main { static <T> void one(T x) { } public static void main(String[] args) { Main.<String, Integer>one("hi"); } }`],
  ["too few type arguments of a call", `public class Main { static <A, B> void two(A a, B b) { } public static void main(String[] args) { Main.<Integer>two(1, 2); } }`],
  ["type arguments no overload has", `public class Main { static <T> void f(T x) { } static <A, B> void f(A x, B y) { } public static void main(String[] args) { Main.<String, Integer>f("hi"); } }`],
  ["int as a type argument of a call", `public class Main { static <T> void one(T x) { } public static void main(String[] args) { Main.<int>one(5); } }`],
  ["int as a type argument of a call without any", `public class Main { static void plain(int x) { } public static void main(String[] args) { Main.<int>plain(5); } }`],
  ["a type parameter bounded by itself", `public class Main { static <T extends U, U extends T> void f(T x) { } public static void main(String[] args) {  } }`],
  ["an open list next to another in a loop", `import java.util.ArrayList; public class Main { static <T> T any() { return null; } static <T> ArrayList<T> listOf(T... x) { return null; } static <T> T[] make(T... x) { return x; } static <T> T first(T a, T b) { return a; } public static void main(String[] args) { boolean q = true; ArrayList<Integer> a = null; ArrayList<Double> b = null; ArrayList<String> c = null; for (String x : (q ? listOf() : c)) { } } }`],
  ["an open call as the receiver", `import java.util.ArrayList; public class Main { static <T> T any() { return null; } static <T> ArrayList<T> listOf(T... x) { return null; } static <T> T[] make(T... x) { return x; } static <T> T first(T a, T b) { return a; } public static void main(String[] args) { boolean q = true; ArrayList<Integer> a = null; ArrayList<Double> b = null; ArrayList<String> c = null; int n = (q ? any() : "a").length(); } }`],
  ["a number for either of two lists", `import java.util.ArrayList; public class Main { static <T> T any() { return null; } static <T> ArrayList<T> listOf(T... x) { return null; } static <T> T[] make(T... x) { return x; } static <T> T first(T a, T b) { return a; } public static void main(String[] args) { boolean q = true; ArrayList<Integer> a = null; ArrayList<Double> b = null; ArrayList<String> c = null; var x = q ? a : b; x.add(1); } }`],
  ["lists of numbers as a list of Number", `import java.util.ArrayList; public class Main { static <T> T any() { return null; } static <T> ArrayList<T> listOf(T... x) { return null; } static <T> T[] make(T... x) { return x; } static <T> T first(T a, T b) { return a; } public static void main(String[] args) { boolean q = true; ArrayList<Integer> a = null; ArrayList<Double> b = null; ArrayList<String> c = null; ArrayList<Number> x = q ? a : b; } }`],
  ["numbers out of a list of texts", `import java.util.ArrayList; public class Main { static <T> T any() { return null; } static <T> ArrayList<T> listOf(T... x) { return null; } static <T> T[] make(T... x) { return x; } static <T> T first(T a, T b) { return a; } public static void main(String[] args) { boolean q = true; ArrayList<Integer> a = null; ArrayList<Double> b = null; ArrayList<String> c = null; for (Number x : q ? a : c) { } } }`],
  ["an open array next to texts", `import java.util.ArrayList; public class Main { static <T> T any() { return null; } static <T> ArrayList<T> listOf(T... x) { return null; } static <T> T[] make(T... x) { return x; } static <T> T first(T a, T b) { return a; } public static void main(String[] args) { boolean q = true; ArrayList<Integer> a = null; ArrayList<Double> b = null; ArrayList<String> c = null; String s = first(make(), new String[0])[0]; } }`],
  ["an int or an Integer printed", `public class Main { static <T> T any() { return null; } static <T extends Comparable<T>> T larger(T a, T b) { return a; } static <T extends Number> T number() { return null; } public static void main(String[] args) { int n = 1; Integer w = 5; System.out.println(switch (n) { case 1 -> 5; default -> w; }); } }`],
  ["anything or a number as a text", `public class Main { static <T> T any() { return null; } static <T extends Comparable<T>> T larger(T a, T b) { return a; } static <T extends Number> T number() { return null; } public static void main(String[] args) { int n = 1; Integer w = 5; System.out.println(String.valueOf(switch (n) { case 1 -> any(); default -> 5; })); } }`],
  ["the larger of two unknown numbers", `public class Main { static <T> T any() { return null; } static <T extends Comparable<T>> T larger(T a, T b) { return a; } static <T extends Number> T number() { return null; } public static void main(String[] args) { int n = 1; Integer w = 5; Object x = larger(number(), number()); } }`],
  ["a case with a variable", `public class Main { static <T> T any() { return null; } static <T extends Comparable<T>> T larger(T a, T b) { return a; } static <T extends Number> T number() { return null; } public static void main(String[] args) { int n = 1; Integer w = 5; switch (n) { case w: } } }`],
  ["a text as an index", `public class Main { static <T> T any() { return null; } static <T extends String> T text() { return null; } static <T extends Double> T half() { return null; } static <T extends Number> T number() { return null; } static <T extends Comparable<T>> T comparable() { return null; } static <T> T one(T x) { return x; } public static void main(String[] args) { int[] a = { 1 }; int x = a[text()]; } }`],
  ["a text as an index to write to", `public class Main { static <T> T any() { return null; } static <T extends String> T text() { return null; } static <T extends Double> T half() { return null; } static <T extends Number> T number() { return null; } static <T extends Comparable<T>> T comparable() { return null; } static <T> T one(T x) { return x; } public static void main(String[] args) { int[] a = { 1 }; a[text()] = 1; } }`],
  ["a comma number as an index", `public class Main { static <T> T any() { return null; } static <T extends String> T text() { return null; } static <T extends Double> T half() { return null; } static <T extends Number> T number() { return null; } static <T extends Comparable<T>> T comparable() { return null; } static <T> T one(T x) { return x; } public static void main(String[] args) { int[] a = { 1 }; int x = a[half()]; } }`],
  ["a text as a size", `public class Main { static <T> T any() { return null; } static <T extends String> T text() { return null; } static <T extends Double> T half() { return null; } static <T extends Number> T number() { return null; } static <T extends Comparable<T>> T comparable() { return null; } static <T> T one(T x) { return x; } public static void main(String[] args) { int[] a = new int[text()]; } }`],
  ["a text as the size of an inner array", `public class Main { static <T> T any() { return null; } static <T extends String> T text() { return null; } static <T extends Double> T half() { return null; } static <T extends Number> T number() { return null; } static <T extends Comparable<T>> T comparable() { return null; } static <T> T one(T x) { return x; } public static void main(String[] args) { int[][] a = new int[1][text()]; } }`],
  ["a text in one case of an index", `public class Main { static <T> T any() { return null; } static <T extends String> T text() { return null; } static <T extends Double> T half() { return null; } static <T extends Number> T number() { return null; } static <T extends Comparable<T>> T comparable() { return null; } static <T> T one(T x) { return x; } public static void main(String[] args) { int n = 1; int[] a = { 1 }; int x = a[switch (n) { case 1 -> 0; default -> text(); }]; } }`],
  ["a text in an array of int", `public class Main { static <T> T any() { return null; } static <T extends String> T text() { return null; } static <T extends Double> T half() { return null; } static <T extends Number> T number() { return null; } static <T extends Comparable<T>> T comparable() { return null; } static <T> T one(T x) { return x; } public static void main(String[] args) { int[] a = { text() }; } }`],
  ["a text as a number of Math", `public class Main { static <T> T any() { return null; } static <T extends String> T text() { return null; } static <T extends Double> T half() { return null; } static <T extends Number> T number() { return null; } static <T extends Comparable<T>> T comparable() { return null; } static <T> T one(T x) { return x; } public static void main(String[] args) { double d = Math.sqrt(text()); } }`],
  ["a text as a char", `public class Main { static <T> T any() { return null; } static <T extends String> T text() { return null; } static <T extends Double> T half() { return null; } static <T extends Number> T number() { return null; } static <T extends Comparable<T>> T comparable() { return null; } static <T> T one(T x) { return x; } public static void main(String[] args) { boolean b = Character.isDigit(text()); } }`],
  ["anything appended", `public class Main { static <T> T any() { return null; } static <T extends String> T text() { return null; } static <T extends Double> T half() { return null; } static <T extends Number> T number() { return null; } static <T extends Comparable<T>> T comparable() { return null; } static <T> T one(T x) { return x; } public static void main(String[] args) { new StringBuilder().append(any()); } }`],
  ["null appended", `public class Main { static <T> T any() { return null; } static <T extends String> T text() { return null; } static <T extends Double> T half() { return null; } static <T extends Number> T number() { return null; } static <T extends Comparable<T>> T comparable() { return null; } static <T> T one(T x) { return x; } public static void main(String[] args) { new StringBuilder().append(null); } }`],
  ["something comparable appended", `public class Main { static <T> T any() { return null; } static <T extends String> T text() { return null; } static <T extends Double> T half() { return null; } static <T extends Number> T number() { return null; } static <T extends Comparable<T>> T comparable() { return null; } static <T> T one(T x) { return x; } public static void main(String[] args) { new StringBuilder().append(comparable()); } }`],
  ["anything inserted", `public class Main { static <T> T any() { return null; } static <T extends String> T text() { return null; } static <T extends Double> T half() { return null; } static <T extends Number> T number() { return null; } static <T extends Comparable<T>> T comparable() { return null; } static <T> T one(T x) { return x; } public static void main(String[] args) { new StringBuilder().insert(0, any()); } }`],
  ["anything as a new String", `public class Main { static <T> T any() { return null; } static <T extends String> T text() { return null; } static <T extends Double> T half() { return null; } static <T extends Number> T number() { return null; } static <T extends Comparable<T>> T comparable() { return null; } static <T> T one(T x) { return x; } public static void main(String[] args) { String s = new String(any()); } }`],
  ["something comparable as a new String", `public class Main { static <T> T any() { return null; } static <T extends String> T text() { return null; } static <T extends Double> T half() { return null; } static <T extends Number> T number() { return null; } static <T extends Comparable<T>> T comparable() { return null; } static <T> T one(T x) { return x; } public static void main(String[] args) { String s = new String(comparable()); } }`],
  ["anything joined", `public class Main { static <T> T any() { return null; } static <T extends String> T text() { return null; } static <T extends Double> T half() { return null; } static <T extends Number> T number() { return null; } static <T extends Comparable<T>> T comparable() { return null; } static <T> T one(T x) { return x; } public static void main(String[] args) { String s = String.join(",", any()); } }`],
  ["anything as a format with a text", `public class Main { static <T> T any() { return null; } static <T extends String> T text() { return null; } static <T extends Double> T half() { return null; } static <T extends Number> T number() { return null; } static <T extends Comparable<T>> T comparable() { return null; } static <T> T one(T x) { return x; } public static void main(String[] args) { String s = String.format(any(), "a"); } }`],
  ["a number as a format", `public class Main { static <T> T any() { return null; } static <T extends String> T text() { return null; } static <T extends Double> T half() { return null; } static <T extends Number> T number() { return null; } static <T extends Comparable<T>> T comparable() { return null; } static <T> T one(T x) { return x; } public static void main(String[] args) { String s = String.format(number()); } }`],
  ["a text compared with a comma number", `public class Main { static <T> T any() { return null; } static <T extends String> T text() { return null; } static <T extends Double> T half() { return null; } static <T extends Number> T number() { return null; } static <T extends Comparable<T>> T comparable() { return null; } static <T> T one(T x) { return x; } public static void main(String[] args) { boolean b = text() == half(); } }`],
  ["a number is a String", `public class Main { static <T> T any() { return null; } static <T extends String> T text() { return null; } static <T extends Double> T half() { return null; } static <T extends Number> T number() { return null; } static <T extends Comparable<T>> T comparable() { return null; } static <T> T one(T x) { return x; } public static void main(String[] args) { boolean b = number() instanceof String; } }`],
  ["a text is an Integer", `public class Main { static <T> T any() { return null; } static <T extends String> T text() { return null; } static <T extends Double> T half() { return null; } static <T extends Number> T number() { return null; } static <T extends Comparable<T>> T comparable() { return null; } static <T> T one(T x) { return x; } public static void main(String[] args) { boolean b = "hi" instanceof Integer; } }`],
  ["an object is an int", `public class Main { static <T> T any() { return null; } static <T extends String> T text() { return null; } static <T extends Double> T half() { return null; } static <T extends Number> T number() { return null; } static <T extends Comparable<T>> T comparable() { return null; } static <T> T one(T x) { return x; } public static void main(String[] args) { Object o = 1; boolean b = o instanceof int; } }`],
  ["? as the type of a call", `public class Main { static <T> T any() { return null; } static <T extends String> T text() { return null; } static <T extends Double> T half() { return null; } static <T extends Number> T number() { return null; } static <T extends Comparable<T>> T comparable() { return null; } static <T> T one(T x) { return x; } public static void main(String[] args) { Main.<?>one("hi"); } }`],
  ["? as the type of a call in a value", `public class Main { static <T> T any() { return null; } static <T extends String> T text() { return null; } static <T extends Double> T half() { return null; } static <T extends Number> T number() { return null; } static <T extends Comparable<T>> T comparable() { return null; } static <T> T one(T x) { return x; } public static void main(String[] args) { String s = Main.<?>one("hi"); } }`],
  ["a bounded ? as the type of a call", `public class Main { static <T> T any() { return null; } static <T extends String> T text() { return null; } static <T extends Double> T half() { return null; } static <T extends Number> T number() { return null; } static <T extends Comparable<T>> T comparable() { return null; } static <T> T one(T x) { return x; } public static void main(String[] args) { String s = Main.<? extends String>one("hi"); } }`],
  ["a list of one element type as another", `import java.util.ArrayList; public class Main { public static void main(String[] args) { ArrayList<String> a = null; boolean b = a instanceof ArrayList<Integer>; } }`],
  ["? extends int", `import java.util.ArrayList; public class Main { public static void main(String[] args) { ArrayList<? extends int> a = null; } }`],
  ["? super byte", `import java.util.ArrayList; public class Main { public static void main(String[] args) { ArrayList<? super byte> a = null; } }`],
  ["? behind new", `import java.util.ArrayList; public class Main { public static void main(String[] args) { ArrayList<?> a = new ArrayList<?>(); } }`],
  ["? in a superclass", `class Box<T> { } class Any extends Box<?> { } public class Main { public static void main(String[] args) { } }`],
  ["? in an interface", `interface Box<T> { } class Any implements Box<? extends String> { } public class Main { public static void main(String[] args) { } }`],
  ["? in the interface of an interface", `interface Box<T> { } interface Any extends Box<?> { } public class Main { public static void main(String[] args) { } }`],
  ["a type parameter that extends an array", `class Box<T extends int[]> { } public class Main { public static void main(String[] args) { } }`],
  ["a type parameter that extends int", `public class Main { static <T extends int> void f() { } public static void main(String[] args) { } }`],
  ...VALUES_IN_OWN_CLASSES.flatMap(([name, value]) => [
    [`${value} as an own ${name}`, `public class Main { public static void main(String[] args) { ${name} x = ${value}; } } class ${name} { }`] as const,
    [`${value} cast to an own ${name}`, `public class Main { public static void main(String[] args) { Object x = (${name}) ${value}; } } class ${name} { }`] as const,
    [`${value} for an own ${name}`, `public class Main { static void f(${name} x) { } public static void main(String[] args) { f(${value}); } } class ${name} { }`] as const,
    [`${value} next to an own ${name}`, `public class Main { static <T extends ${name}> T id(T x) { return x; } public static void main(String[] args) { id(${value}); } } class ${name} { }`] as const,
  ]),
  ["String<Integer>", `public class Main { public static void main(String[] args) { String<Integer> x = "hi"; } }`],
  ["Object<String>", `public class Main { public static void main(String[] args) { Object<String> x = null; } }`],
  ["String<int>", `public class Main { public static void main(String[] args) { String<int> x = null; } }`],
  ["String with an unknown type", `public class Main { public static void main(String[] args) { String<Fehlt> x = null; } }`],
  ["new String<Integer>", `public class Main { public static void main(String[] args) { String x = new String<Integer>("c"); } }`],
  ["new String<>", `public class Main { public static void main(String[] args) { String x = new String<>("c"); } }`],
  ["a cast to String<Integer>", `public class Main { public static void main(String[] args) { Object x = "a"; String y = (String<Integer>) x; } }`],
  ["an array of String<Integer>", `public class Main { public static void main(String[] args) { Object[] x = new String<Integer>[2]; } }`],
  ["T<String>", `public class Main { static <T> void f(T<String> x) { } public static void main(String[] args) { } }`],
  ["T<String> in a list", `public class Main<T> { java.util.ArrayList<T<String>> list; public static void main(String[] args) { } }`],
  ["a type parameter that extends String<Integer>", `class Box<T extends String<Integer>> { } public class Main {  public static void main(String[] args) { } }`],
  ["x += 1 of a T extends Integer", `public class Main { static <T extends Integer> void f(T x) { x += 1; } public static void main(String[] args) { } }`],
  ["x -= 1 of a T extends Integer", `public class Main { static <T extends Integer> void f(T x) { x -= 1; } public static void main(String[] args) { } }`],
  ["x <<= 1 of a T extends Integer", `public class Main { static <T extends Integer> void f(T x) { x <<= 1; } public static void main(String[] args) { } }`],
  ["x |= 1 of a T extends Integer", `public class Main { static <T extends Integer> void f(T x) { x |= 1; } public static void main(String[] args) { } }`],
  ["x *= 2 of a T extends Double", `public class Main { static <T extends Double> void f(T x) { x *= 2; } public static void main(String[] args) { } }`],
  ["x += x of a T extends Integer", `public class Main { static <T extends Integer> void f(T x) { x += x; } public static void main(String[] args) { } }`],
  ["x &= false of a T extends Boolean", `public class Main { static <T extends Boolean> void f(T x) { x &= false; } public static void main(String[] args) { } }`],
  ["x += 1 of a T extends String", `public class Main { static <T extends String> void f(T x) { x += 1; } public static void main(String[] args) { } }`],
  ["x += 'c' of a T extends String", `public class Main { static <T extends String> void f(T x) { x += 'c'; } public static void main(String[] args) { } }`],
  ["x += null of a T extends String", `public class Main { static <T extends String> void f(T x) { x += null; } public static void main(String[] args) { } }`],
  ["Object y = x + 1 of a T extends String", `public class Main { static <T extends String> void f(T x) { Object y = x + 1; } public static void main(String[] args) { } }`],
  ["x += 'a' of a T extends Number", `public class Main { static <T extends Number> void f(T x) { x += "a"; } public static void main(String[] args) { } }`],
  ["x += 'a' of a T extends Comparable<Integer>", `public class Main { static <T extends Comparable<Integer>> void f(T x) { x += "a"; } public static void main(String[] args) { } }`],
  ["x += 'a' of a T extends Integer", `public class Main { static <T extends Integer> void f(T x) { x += "a"; } public static void main(String[] args) { } }`],
  ["x++ of a T extends Number", `public class Main { static <T extends Number> void f(T x) { x++; } public static void main(String[] args) { } }`],
  ["+= 1 of an element of T[]", `public class Main { static <T extends Integer> void f(T[] x) { x[0] += 1; } public static void main(String[] args) { } }`],
  ["*= 2 of an attribute T", `class Box<T extends Double> { T v; void f() { v *= 2; } } public class Main {  public static void main(String[] args) { } }`],
  ["a T extends String cast to int", `public class Main { static <T extends String> int f(T x) { return (int) x; } public static void main(String[] args) { } }`],
  ["a T extends Comparable<String> cast to int", `public class Main { static <T extends Comparable<String>> int f(T x) { return (int) x; } public static void main(String[] args) { } }`],
  ["a T extends Comparable<T> cast to int", `public class Main { static <T extends Comparable<T>> int f(T x) { return (int) x; } public static void main(String[] args) { } }`],
  ["a T extends Integer cast to byte", `public class Main { static <T extends Integer> byte f(T x) { return (byte) x; } public static void main(String[] args) { } }`],
  ["a T extends Integer cast to char", `public class Main { static <T extends Integer> char f(T x) { return (char) x; } public static void main(String[] args) { } }`],
  ["a T extends Main cast to int", `public class Main { static <T extends Main> int f(T x) { return (int) x; } public static void main(String[] args) { } }`],
  ["a Comparable<?> cast to int", `public class Main { static int f(Comparable<?> x) { return (int) x; } public static void main(String[] args) { } }`],
  ["a Comparable<? extends Number> cast to int", `public class Main { static int f(Comparable<? extends Number> x) { return (int) x; } public static void main(String[] args) { } }`],
  ["a Comparable<? super Integer> cast to int", `public class Main { static int f(Comparable<? super Integer> x) { return (int) x; } public static void main(String[] args) { } }`],
  ["an unknown Comparable cast to int", `public class Main { static <T extends Comparable<T>> T f() { return null; } int g() { return (int) f(); } public static void main(String[] args) { } }`],
  ["a text cast to a T extends Comparable<Integer>", `public class Main { static <T extends Comparable<Integer>> T f() { return (T) "a"; } public static void main(String[] args) { } }`],
  ["a Comparable<String> cast to a T extends Comparable<Integer>", `public class Main { static <T extends Comparable<Integer>, S extends Comparable<String>> T f(S x) { return (T) x; } public static void main(String[] args) { } }`],
  ["case 'A' for a Integer", `public class Main { static void f(Integer x) { switch (x) { case 'A': break; default: } } public static void main(String[] args) { } }`],
  ["case (byte) 5 for a Integer", `public class Main { static void f(Integer x) { switch (x) { case (byte) 5: break; default: } } public static void main(String[] args) { } }`],
  ["case (short) 5 for a Integer", `public class Main { static void f(Integer x) { switch (x) { case (short) 5: break; default: } } public static void main(String[] args) { } }`],
  ["case Byte.MAX_VALUE for a Integer", `public class Main { static void f(Integer x) { switch (x) { case Byte.MAX_VALUE: break; default: } } public static void main(String[] args) { } }`],
  ["case 200 for a Byte", `public class Main { static void f(Byte x) { switch (x) { case 200: break; default: } } public static void main(String[] args) { } }`],
  ["case -1 for a Character", `public class Main { static void f(Character x) { switch (x) { case -1: break; default: } } public static void main(String[] args) { } }`],
  ["case 5 for a T extends Integer", `public class Main { static <T extends Integer> void f(T x) { switch (x) { case 5: break; default: } } public static void main(String[] args) { } }`],
  ["a constant of an enum for a T", `public class Main { enum Color { RED } static <T extends Color> void f(T x) { switch (x) { case RED: break; default: } } public static void main(String[] args) { } }`],
  ["a type only one of two values has", `interface Named { } class A implements Named { } class B { } public class Main { static <T> T last(T a, T b) { return b; } public static void main(String[] args) { Named x = last(new A(), new B()); } }`],
  ["Comparable<Integer> of an int and a double", `public class Main { static <T> T last(T a, T b) { return b; } public static void main(String[] args) { Comparable<Integer> x = last(1, 2.5); } }`],
  ["the rounded double as an int", `public class Main { public static void main(String[] args) { int x = Math.round(2.5); } }`],
  ["the rounded int as a byte", `public class Main { public static void main(String[] args) { byte x = Math.round(5); } }`],
  ["round of a Number", `public class Main { public static void main(String[] args) { Number n = 5; Object x = Math.round(n); } }`],
  ["two numbers of a switch in a conditional as a char", `public class Main { public static void main(String[] args) { boolean b = true; int x = 1; char c = b ? switch (x) { case 1 -> 7; default -> 8; } : 9; } }`],
  ["an int of an open call in a call", `public class Main { static <T extends Integer> T one() { return null; } static <T extends Boolean> T flag() { return null; } static <T extends Byte> T small() { return null; } static <T> T same(T x) { return x; } public static void main(String[] args) { int x = same(one()); } }`],
  ["a double of an open call in a call", `public class Main { static <T extends Integer> T one() { return null; } static <T extends Boolean> T flag() { return null; } static <T extends Byte> T small() { return null; } static <T> T same(T x) { return x; } public static void main(String[] args) { double x = same(small()); } }`],
  ["an index of an open call in a call", `public class Main { static <T extends Integer> T one() { return null; } static <T extends Boolean> T flag() { return null; } static <T extends Byte> T small() { return null; } static <T> T same(T x) { return x; } public static void main(String[] args) { int x = new int[9][same(one())]; } }`],
  ["a condition of an open call in a call", `public class Main { static <T extends Integer> T one() { return null; } static <T extends Boolean> T flag() { return null; } static <T extends Byte> T small() { return null; } static <T> T same(T x) { return x; } public static void main(String[] args) { if (same(flag())) { } } }`],
  ["an open call in a call plus 1", `public class Main { static <T extends Integer> T one() { return null; } static <T extends Boolean> T flag() { return null; } static <T extends Byte> T small() { return null; } static <T> T same(T x) { return x; } public static void main(String[] args) { Object x = same(one()) + 1; } }`],
  ["the method of an open call in a call", `public class Main { static <T extends Integer> T one() { return null; } static <T extends Boolean> T flag() { return null; } static <T extends Byte> T small() { return null; } static <T> T same(T x) { return x; } public static void main(String[] args) { int x = same(one()).intValue(); } }`],
  ["case 1 for a T extends Byte", `public class Main { static <T extends Byte> void f(T x) { switch (x) { case 1: break; default: } } public static void main(String[] args) { } }`],
  ["1 as a T extends Byte", `public class Main { static <T extends Byte> void f(T x) { x = 1; } public static void main(String[] args) { } }`],
  ["a text twice behind case, once as a constant in an enum", `public class Main { enum E { A; static final String S = "hello"; } public static void main(String[] args) { switch ("x") { case E.S -> { } case "hello" -> { } default -> { } } } }`],
  ["a number twice behind case, once as a constant in an enum", `public class Main { enum E { A; static final int X = 1; } public static void main(String[] args) { switch (2) { case E.X -> { } case 1 -> { } default -> { } } } }`],
  ["Map.Entry next to an own Map", `public class Main { public static void main(String[] args) { Map.Entry<String, String> e = null; } } class Map { }`],
  ["a check for a type argument nothing tells", `class Box<T> { } class Label<T> extends Box<String> { } class Pair<A, B> extends Box<A> { } public class Main { public static void main(String[] args) { Box<String> b = new Label<Double>(); System.out.println(b instanceof Label<Integer>); } }`],
  ["a check for the second of two type arguments", `class Box<T> { } class Label<T> extends Box<String> { } class Pair<A, B> extends Box<A> { } public class Main { public static void main(String[] args) { Box<String> b = new Pair<String, Integer>(); System.out.println(b instanceof Pair<String, Double>); } }`],
  ["a raw value checked for a type argument", `class Box<T> { } class Label<T> extends Box<String> { } class Pair<A, B> extends Box<A> { } public class Main { public static void main(String[] args) { Box b = new Box<String>(); System.out.println(b instanceof Box<String>); } }`],
  ["a cast from unknown numbers to texts", `class Box<T> { } class Label<T> extends Box<String> { } class Pair<A, B> extends Box<A> { } public class Main { public static void main(String[] args) { Box<? extends Number> b = null; Label<Integer> l = (Label<Integer>) b; } }`],
  ["fewer type parameters than the inherited method", `import java.util.*; class A { <T, U> void f(ArrayList<T> a, ArrayList<U> b) { } } class B extends A { <T> void f(ArrayList<T> a, ArrayList<T> b) { } } public class Main { public static void main(String[] args) { } }`],
  ["a type parameter with another bound", `import java.util.*; class A { <T> void f(ArrayList<T> a) { } } class B extends A { <T extends Number> void f(ArrayList<T> a) { } } public class Main { public static void main(String[] args) { } }`],
  ["a generic method for one without type parameters", `class A { String f(Object x) { return null; } } class B extends A { <T> String f(T x) { return null; } } public class Main { public static void main(String[] args) { } }`],
  ["a list of other elements as the parameter", `import java.util.*; class A { void f(ArrayList<String> a) { } } class B extends A { void f(ArrayList<Integer> a) { } } public class Main { public static void main(String[] args) { } }`],
  ["a list of certain elements instead of a raw one", `import java.util.*; class A { void f(ArrayList a) { } } class B extends A { void f(ArrayList<String> a) { } } public class Main { public static void main(String[] args) { } }`],
  ["a type parameter in equals", `class A { public <T> boolean equals(T o) { return true; } } public class Main { public static void main(String[] args) { } }`],
  ["two interfaces with lists of different elements", `import java.util.*; interface A { void f(ArrayList<String> a); } interface B { void f(ArrayList<Integer> a); } interface C extends A, B { } public class Main { public static void main(String[] args) { } }`],
  ["a type parameter that a raw superclass does not have", `import java.util.*; class A<T> { void f(ArrayList<String> a) { } } class B extends A { void f(ArrayList<String> a) { } } public class Main { public static void main(String[] args) { } }`],
  ["elements of a list in a raw object", `import java.util.*; class A<T> { ArrayList<String> names = new ArrayList<>(); } public class Main { public static void main(String[] args) { A a = new A(); for (String s : a.names) { } } }`],
  ["<> without new: a variable", `import java.util.*; public class Main { public static void main(String[] args) { ArrayList<> x = new ArrayList<>(); } }`],
  ["<> without new: a String", `public class Main { public static void main(String[] args) { String<> x = "hi"; } }`],
  ["<> without new: an Integer", `public class Main { public static void main(String[] args) { Integer<> x = 5; } }`],
  ["<> without new: a type parameter", `public class Main { static <T> void f(T<> x) { } public static void main(String[] args) { } }`],
  ["<> without new: a superclass", `import java.util.*; class A extends ArrayList<> { } public class Main { public static void main(String[] args) { } }`],
  ["<> without new: an interface", `class A implements Comparable<> { public int compareTo(Object o) { return 0; } } public class Main { public static void main(String[] args) { } }`],
  ["<> without new: a cast", `import java.util.*; public class Main { public static void main(String[] args) { Object o = null; ArrayList<String> x = (ArrayList<>) o; } }`],
  ["<> without new: instanceof", `import java.util.*; public class Main { public static void main(String[] args) { Object o = null; System.out.println(o instanceof ArrayList<>); } }`],
  ["<> without new: inside of other types", `import java.util.*; public class Main { public static void main(String[] args) { ArrayList<ArrayList<>> x = new ArrayList<>(); } }`],
  ["<> without new: parameters and results", `import java.util.*; public class Main { static ArrayList<> f(HashMap<> m) { return null; } public static void main(String[] args) { } }`],
  ["<> behind new String", `public class Main { public static void main(String[] args) { String s = new String<>("a"); } }`],
  ["values of any number that are not last in a record", `record R(int... a, int b) { } public class Main { public static void main(String[] args) { } }`],
  ["an exception the type argument names", `class Late extends Exception { } class Early extends Exception { } class Box<T extends Exception> { T problem; void open() throws T { } } public class Main { public static void main(String[] args) { Box<Late> box = new Box<>(); box.open(); } }`],
  ["a caught exception the type argument excludes", `class Late extends Exception { } class Early extends Exception { } class Box<T extends Exception> { T problem; void open() throws T { } } public class Main { public static void main(String[] args) { Box<Late> box = new Box<>(); try { box.open(); } catch (Early e) { } catch (Late e) { } } }`],
  ["an exception of an unknown type argument", `class Late extends Exception { } class Early extends Exception { } class Box<T extends Exception> { T problem; void open() throws T { } } public class Main { public static void main(String[] args) { Box<?> box = new Box<Late>(); box.open(); } }`],
  ["an exception of a raw object", `class Late extends Exception { } class Early extends Exception { } class Box<T extends Exception> { T problem; void open() throws T { } } public class Main { public static void main(String[] args) { Box box = new Box<Late>(); box.open(); } }`],
  ["an exception of a lower bound", `class Late extends Exception { } class Early extends Exception { } class Box<T extends Exception> { T problem; void open() throws T { } } public class Main { public static void main(String[] args) { Box<? super Late> box = new Box<Late>(); box.open(); } }`],
  ["an exception of an argument", `class Late extends Exception { } class Early extends Exception { } public class Main { static <T extends Exception> void fail(T t) throws T { throw t; } public static void main(String[] args) { fail(new Late()); } }`],
  ["an exception named in front of the call", `class Late extends Exception { } class Early extends Exception { } public class Main { static <T extends Exception> void run() throws T { } public static void main(String[] args) { Main.<Late>run(); } }`],
  ["an exception the place of the result asks for", `class Late extends Exception { } class Early extends Exception { } public class Main { static <T extends Exception> T make() throws T { return null; } public static void main(String[] args) { Late late = make(); } }`],
  ["an exception whose bound is checked", `class Late extends Exception { } class Early extends Exception { } public class Main { static <T extends Late> void run() throws T { } public static void main(String[] args) { run(); } }`],
  ["an exception of a new object without type arguments", `class Box<T extends Exception> { Box() throws T { } } public class Main { public static void main(String[] args) { new Box<>(); } }`],
  ["an exception of an argument that is still open", `class Late extends Exception { } class Early extends Exception { } public class Main { static <T extends Exception> void run(Job<T> job) throws T { } public static void main(String[] args) { run(new Job<>()); } } class Job<T extends Exception> { }`],
  ["an exception of the superclass constructor", `class Late extends Exception { } class Early extends Exception { } class Box<T extends Exception> { Box() throws T { } } class LateBox extends Box<Late> { LateBox() { } } public class Main { public static void main(String[] args) { } }`],
  ["an exception of the superclass constructor without an own one", `class Late extends Exception { } class Early extends Exception { } class Box<T extends Exception> { Box() throws T { } } class LateBox extends Box<Late> { } public class Main { public static void main(String[] args) { } }`],
  ["a wider exception than the type argument allows", `class Late extends Exception { } class Early extends Exception { } class Box<T extends Exception> { T problem; void open() throws T { } } class Quiet extends Box<RuntimeException> { void open() throws Late { } } public class Main { public static void main(String[] args) { } }`],
  ["Exception where only T is announced", `class Box<T extends Exception> { void open() throws T { throw new Exception(); } } public class Main { public static void main(String[] args) { } }`],
  ["T where nothing is announced", `class Box<T extends Exception> { T problem; void open() { throw problem; } } public class Main { public static void main(String[] args) { } }`],
  ["T where only a narrower type parameter is announced", `class Box<T extends Exception, U extends T> { void open(T t) throws U { throw t; } } public class Main { public static void main(String[] args) { } }`],
  ["a class of its own caught although T is thrown", `class Late extends Exception { } class Early extends Exception { } class Box<T extends Exception> { void open(T t) { try { throw t; } catch (Late e) { } catch (Exception e) { } } } public class Main { public static void main(String[] args) { } }`],
  ["throws with a type parameter for all types", `class Box { <T> void open() throws T { } } public class Main { public static void main(String[] args) { } }`],
  ["catch with the type parameter of a method", `public class Main { static <T extends Exception> void run() { try { System.out.println(); } catch (T e) { } } public static void main(String[] args) { } }`],
  ["catch with the type parameter of a class", `class Box<T extends Exception> { void run() { try { System.out.println(); } catch (T e) { } } } public class Main { public static void main(String[] args) { } }`],
  ["catch with a type parameter among others", `class Box<T extends RuntimeException> { void run() { try { System.out.println(); } catch (IllegalStateException | T e) { } } } public class Main { public static void main(String[] args) { } }`],
  ["an exception class that is part of a generic one", `class Box<T> { class Problem extends Exception { } } public class Main { public static void main(String[] args) { } }`],
  ["an exception class deep in a generic one", `class Box<T> { class Part { class Problem extends RuntimeException { } } } public class Main { public static void main(String[] args) { } }`],
  ["a static variable of type T", `class Box<T> { static T value; } public class Main { public static void main(String[] args) { } }`],
  ["a static list of T", `import java.util.*; class Box<T> { static ArrayList<T> all = new ArrayList<>(); } public class Main { public static void main(String[] args) { } }`],
  ["T behind new in a static variable", `import java.util.*; class Box<T> { static Object all = new ArrayList<T>(); } public class Main { public static void main(String[] args) { } }`],
  ["T in a static block", `class Box<T> { static { T value = null; } } public class Main { public static void main(String[] args) { } }`],
  ["T in a static class", `class Box<T> { static class Part { T value; } } public class Main { public static void main(String[] args) { } }`],
  ["T in the superclass of a static class", `class Box<T> { static class Part extends Box<T> { } } public class Main { public static void main(String[] args) { } }`],
  ["T in an enum of a generic class", `class Box<T> { enum Color { RED; T value; } } public class Main { public static void main(String[] args) { } }`],
  ["T in a record of a generic class", `class Box<T> { record Part(T value) { } } public class Main { public static void main(String[] args) { } }`],
  ["T in an interface of a generic class", `class Box<T> { interface Part { T value(); } } public class Main { public static void main(String[] args) { } }`],
  ["T in a class of a generic interface", `interface Box<T> { class Part { T value; } } public class Main { public static void main(String[] args) { } }`],
  ["T in a constant of an interface", `interface Box<T> { T NOTHING = null; } public class Main { public static void main(String[] args) { } }`],
  ["T in a static method next to a class T", `class T { } class Box<T> { static void run() { T value = null; } } public class Main { public static void main(String[] args) { } }`],
  ["T behind throws of a static method", `class Box<T extends Exception> { static void run() throws T { } } public class Main { public static void main(String[] args) { } }`],
  ["an inner class in a static method of a generic class", `class Box<T> { class Node { } static void run() { Node node = null; } } public class Main { public static void main(String[] args) { } }`],
  ["an inner class in a static method with its own T", `class Box<T> { class Node { } static <T> void run() { Node node = null; } } public class Main { public static void main(String[] args) { } }`],
  ["a new array of inner classes", `class Box<T> { class Node { } Node[] nodes = new Node[3]; } public class Main { public static void main(String[] args) { } }`],
  ["rows of inner classes", `class Box<T> { class Node { } Node[][] nodes = new Node[3][]; } public class Main { public static void main(String[] args) { } }`],
  ["inner classes in braces", `class Box<T> { class Node { } Node[] nodes = { }; } public class Main { public static void main(String[] args) { } }`],
  ["inner classes of the generic superclass", `class Box<T> { class Node { } } class Sub extends Box<String> { Node[] nodes = new Node[3]; } public class Main { public static void main(String[] args) { } }`],
  ["a check for an inner class of a generic class", `class Box<T> { class Node { boolean isNode(Object o) { return o instanceof Node; } } } public class Main { public static void main(String[] args) { } }`],
  ["generic elements in braces", `class Box<T> { } public class Main { public static void main(String[] args) { Box<String>[] all = { new Box<String>() }; } }`],
  ["generic elements in braces of a list", `import java.util.*; public class Main { public static void main(String[] args) { ArrayList<String>[] all = { }; } }`],
  ["generic elements in rows of braces", `import java.util.*; public class Main { public static void main(String[] args) { ArrayList<String>[][] all = { { new ArrayList<>() } }; } }`],
  ["T in braces", `class Box<T> { T[] all = { null }; } public class Main { public static void main(String[] args) { } }`],
  ["T in braces of a method", `public class Main { static <T> void run(T x) { T[] all = { x }; } public static void main(String[] args) {  } }`],
  ["a new array of T with braces", `class Box<T> { Object all = new T[] { null }; } public class Main { public static void main(String[] args) { } }`],
  ["a number for S extends T in a box of unknown numbers", `import java.util.*; class Box<T> { T value; T[] all; <S extends T> void put(S s) { } <S extends T> S none() { return null; } } public class Main { public static void main(String[] args) { Box<? extends Number> box = null; box.put(3); } }`],
  ["a text for S extends T in a box of anything", `import java.util.*; class Box<T> { T value; T[] all; <S extends T> void put(S s) { } <S extends T> S none() { return null; } } public class Main { public static void main(String[] args) { Box<?> box = null; box.put("a"); } }`],
  ["a wide number for S extends T in a box above Integer", `import java.util.*; class Box<T> { T value; T[] all; <S extends T> void put(S s) { } <S extends T> S none() { return null; } } public class Main { public static void main(String[] args) { Number n = 3.5; Box<? super Integer> box = null; box.put(n); } }`],
  ["a type in front of a call in a box of unknown numbers", `import java.util.*; class Box<T> { T value; T[] all; <S extends T> void put(S s) { } <S extends T> S none() { return null; } } public class Main { public static void main(String[] args) { Box<? extends Number> box = null; box.<Integer>put(3); } }`],
  ["an Integer out of a box of unknown numbers", `import java.util.*; class Box<T> { T value; T[] all; <S extends T> void put(S s) { } <S extends T> S none() { return null; } } public class Main { public static void main(String[] args) { Box<? extends Number> box = null; Integer n = box.none(); } }`],
  ["two boxes of unknown types for one type parameter", `import java.util.*; class NumberBox<T extends Number> { T value; } public class Main { static <T extends Number> void join(NumberBox<T> a, NumberBox<T> b) { } public static void main(String[] args) { NumberBox<?> a = null; NumberBox<?> b = null; join(a, b); } }`],
  ["a number next to a box of an unknown type", `import java.util.*; class NumberBox<T extends Number> { T value; } public class Main { static <T extends Number> void join(NumberBox<T> a, T b) { } public static void main(String[] args) { NumberBox<?> a = null; join(a, 3); } }`],
  ["a list of unknown types that need an order", `import java.util.*; public class Main { static <T extends Comparable<T>> void sort(ArrayList<T> list) { } public static void main(String[] args) { ArrayList<? extends Integer> list = null; sort(list); } }`],
  ["a list of unknown numbers where Integer is needed", `import java.util.*; public class Main { static <T extends Integer> void sum(ArrayList<T> list) { } public static void main(String[] args) { ArrayList<? extends Number> list = null; sum(list); } }`],
  ["a list of lists of unknown types", `import java.util.*; public class Main { static <T> void show(ArrayList<ArrayList<T>> list) { } public static void main(String[] args) { ArrayList<ArrayList<?>> list = null; show(list); } }`],
  ["a list of any lists of unknown types", `import java.util.*; public class Main { static <T> void show(ArrayList<? extends ArrayList<T>> list) { } public static void main(String[] args) { ArrayList<ArrayList<?>> list = null; show(list); } }`],
  ["an array of lists of unknown types", `import java.util.*; public class Main { static <T> void show(ArrayList<T>[] lists) { } public static void main(String[] args) { ArrayList<?>[] lists = null; show(lists); } }`],
  ["two unknown types of a map for one type parameter", `import java.util.*; public class Main { static <T> void show(HashMap<T, T> map) { } public static void main(String[] args) { HashMap<?, ?> map = null; show(map); } }`],
  ["a list of an unknown type kept as a list of objects", `import java.util.*; public class Main { static <T> ArrayList<T> same(ArrayList<T> list) { return list; } public static void main(String[] args) { ArrayList<?> list = null; ArrayList<Object> all = same(list); } }`],
  ["a number stored in a box of unknown numbers", `import java.util.*; class Box<T> { T value; T[] all; <S extends T> void put(S s) { } <S extends T> S none() { return null; } } public class Main { public static void main(String[] args) { Box<? extends Number> box = null; box.value = 3; } }`],
  ["an object stored in a box of anything", `import java.util.*; class Box<T> { T value; T[] all; <S extends T> void put(S s) { } <S extends T> S none() { return null; } } public class Main { public static void main(String[] args) { Object o = "a"; Box<?> box = null; box.value = o; } }`],
  ["a text stored in a box above Integer", `import java.util.*; class Box<T> { T value; T[] all; <S extends T> void put(S s) { } <S extends T> S none() { return null; } } public class Main { public static void main(String[] args) { Box<? super Integer> box = null; box.value = "a"; } }`],
  ["a number stored in the array of a box of unknown numbers", `import java.util.*; class Box<T> { T value; T[] all; <S extends T> void put(S s) { } <S extends T> S none() { return null; } } public class Main { public static void main(String[] args) { Box<? extends Number> box = null; box.all[0] = 3; } }`],
  ["an array stored in a box of unknown numbers", `import java.util.*; class Box<T> { T value; T[] all; <S extends T> void put(S s) { } <S extends T> S none() { return null; } } public class Main { public static void main(String[] args) { Box<? extends Number> box = null; box.all = new Integer[1]; } }`],
  ["a number in the inner class of a chain of texts", `import java.util.*; class Chain<T> { class Node { T value; Node next; } Node first; void put(Node n) { } ArrayList<T> list; } public class Main { public static void main(String[] args) { Chain<String> c = new Chain<>(); Chain<Integer> d = new Chain<>(); c.first.value = 3; } }`],
  ["a text out of the inner class of a chain of numbers", `import java.util.*; class Chain<T> { class Node { T value; Node next; } Node first; void put(Node n) { } ArrayList<T> list; } public class Main { public static void main(String[] args) { Chain<String> c = new Chain<>(); Chain<Integer> d = new Chain<>(); String s = d.first.value; } }`],
  ["the inner class of another chain", `import java.util.*; class Chain<T> { class Node { T value; Node next; } Node first; void put(Node n) { } ArrayList<T> list; } public class Main { public static void main(String[] args) { Chain<String> c = new Chain<>(); Chain<Integer> d = new Chain<>(); c.first = d.first; } }`],
  ["the inner class of another chain as an argument", `import java.util.*; class Chain<T> { class Node { T value; Node next; } Node first; void put(Node n) { } ArrayList<T> list; } public class Main { public static void main(String[] args) { Chain<String> c = new Chain<>(); Chain<Integer> d = new Chain<>(); c.put(d.first); } }`],
  ["the inner class of another chain in a variable", `import java.util.*; class Chain<T> { class Node { T value; Node next; } Node first; void put(Node n) { } ArrayList<T> list; } public class Main { public static void main(String[] args) { Chain<String> c = new Chain<>(); Chain<Integer> d = new Chain<>(); var n = c.first; n = d.first; } }`],
  ["the inner class of another chain behind a dot", `import java.util.*; class Chain<T> { class Node { T value; Node next; } Node first; void put(Node n) { } ArrayList<T> list; } public class Main { public static void main(String[] args) { Chain<String> c = new Chain<>(); Chain<Integer> d = new Chain<>(); c.first.next = d.first; } }`],
  ["the inner class of another chain with its type written", `import java.util.*; class Chain<T> { class Node { T value; Node next; } Node first; void put(Node n) { } ArrayList<T> list; } public class Main { public static void main(String[] args) { Chain<String> c = new Chain<>(); Chain<Integer> d = new Chain<>(); Chain<String>.Node n = d.first; } }`],
  ["a text out of the inner class of a raw chain", `import java.util.*; class Chain<T> { class Node { T value; Node next; } Node first; void put(Node n) { } ArrayList<T> list; } public class Main { public static void main(String[] args) { Chain<String> c = new Chain<>(); Chain<Integer> d = new Chain<>(); Chain raw = c; String s = raw.first.value; } }`],
  ["a text out of a raw inner class", `import java.util.*; class Chain<T> { class Node { T value; Node next; } Node first; void put(Node n) { } ArrayList<T> list; } public class Main { public static void main(String[] args) { Chain<String> c = new Chain<>(); Chain<Integer> d = new Chain<>(); Chain.Node n = c.first; String s = n.value; } }`],
  ["a value in the inner class of an unknown chain", `import java.util.*; class Chain<T> { class Node { T value; Node next; } Node first; void put(Node n) { } ArrayList<T> list; } public class Main { public static void main(String[] args) { Chain<?> c = new Chain<String>(); c.first.value = "x"; } }`],
  ["an inner class in an unknown chain", `import java.util.*; class Chain<T> { class Node { T value; Node next; } Node first; void put(Node n) { } ArrayList<T> list; } public class Main { public static void main(String[] args) { Chain<String> c = new Chain<>(); Chain<Integer> d = new Chain<>(); Chain<?> u = c; u.first = d.first; } }`],
  ["a list in an unknown chain", `import java.util.*; class Chain<T> { class Node { T value; Node next; } Node first; void put(Node n) { } ArrayList<T> list; } public class Main { public static void main(String[] args) { Chain<String> c = new Chain<>(); Chain<Integer> d = new Chain<>(); Chain<?> u = c; u.list = new ArrayList<Integer>(); } }`],
  ["the inner class of a chain in a list of others", `import java.util.*; class Chain<T> { class Node { T value; Node next; } Node first; void put(Node n) { } ArrayList<T> list; } public class Main { public static void main(String[] args) { Chain<String> c = new Chain<>(); Chain<Integer> d = new Chain<>(); ArrayList<Chain<String>.Node> all = new ArrayList<>(); all.add(d.first); } }`],
  ["the inner class of another chain in a subclass", `import java.util.*; class Chain<T> { class Node { T value; Node next; } Node first; void put(Node n) { } ArrayList<T> list; } class Names extends Chain<String> { void take(Chain<Integer> d) { first = d.first; } } public class Main { public static void main(String[] args) {  } }`],
  ["a number for an inherited inner class", `import java.util.*; class Chain<T> { class Node { T value; Node next; } Node first; void put(Node n) { } ArrayList<T> list; } class Names extends Chain<String> { void fill() { Node n = new Node(); n.value = 3; } } public class Main { public static void main(String[] args) {  } }`],
  ["a text out of the inner class of a raw superclass", `import java.util.*; class Chain<T> { class Node { T value; Node next; } Node first; void put(Node n) { } ArrayList<T> list; } class Names extends Chain { void fill() { Node n = new Node(); String s = n.value; } } public class Main { public static void main(String[] args) {  } }`],
  ["a check for the inner class of a certain chain", `import java.util.*; class Chain<T> { class Node { T value; Node next; } Node first; void put(Node n) { } ArrayList<T> list; } public class Main { public static void main(String[] args) { Object o = null; System.out.println(o instanceof Chain<String>.Node); } }`],
  ["another inner class as the result of an override", `import java.util.*; class Chain<T> { class Node { T value; Node next; } Node first; void put(Node n) { } ArrayList<T> list; } abstract class Maker<T> { class Part { T value; } abstract Part make(); } class Texts extends Maker<String> { Maker<Integer>.Part make() { return null; } } public class Main { public static void main(String[] args) {  } }`],
  ["another inner class as the parameter of an override", `import java.util.*; class Chain<T> { class Node { T value; Node next; } Node first; void put(Node n) { } ArrayList<T> list; } abstract class Maker<T> { class Part { T value; } abstract void take(Part p); } class Texts extends Maker<String> { void take(Maker<Integer>.Part p) { } } public class Main { public static void main(String[] args) {  } }`],
  ["methods only the chain of an inner class tells apart", `import java.util.*; class Chain<T> { class Node { T value; Node next; } Node first; void put(Node n) { } ArrayList<T> list; } class Two { void f(Chain<String>.Node n) { } void f(Chain<Integer>.Node n) { } } public class Main { public static void main(String[] args) {  } }`],
  ["an inner class without its own type arguments", `import java.util.*; class Table<K> { class Cell<V> { K key; V value; } static class Entry { } Cell<Integer> cell; } public class Main { public static void main(String[] args) { Table<String>.Cell c = null; } }`],
  ["an inner class with only its own type arguments", `import java.util.*; class Table<K> { class Cell<V> { K key; V value; } static class Entry { } Cell<Integer> cell; } public class Main { public static void main(String[] args) { Table.Cell<Integer> c = null; } }`],
  ["other type arguments of an inner class", `import java.util.*; class Table<K> { class Cell<V> { K key; V value; } static class Entry { } Cell<Integer> cell; } public class Main { public static void main(String[] args) { Table<String> t = new Table<>(); Table<String>.Cell<String> c = t.cell; } }`],
  ["type arguments in front of a static class", `import java.util.*; class Table<K> { class Cell<V> { K key; V value; } static class Entry { } Cell<Integer> cell; } public class Main { public static void main(String[] args) { Table<String>.Entry e = null; } }`],
  ["a static class that uses an inner one", `import java.util.*; class Chain<T> { class Node { T value; Node next; } Node first; void put(Node n) { } ArrayList<T> list; } class Holder<T> { static class Part { Node n; } class Node { } } public class Main { public static void main(String[] args) {  } }`],
  ["a static subclass of an inner class", `import java.util.*; class Chain<T> { class Node { T value; Node next; } Node first; void put(Node n) { } ArrayList<T> list; } class Holder<T> { class Node { } static class Part extends Node { } } public class Main { public static void main(String[] args) {  } }`],
  ["a type argument above a type that does not fit the bound", `import java.util.*; class NumBox<T extends Number> { T value; } class Sorted<T extends Comparable<T>> { T value; } class Box<T> { T v; } class Lists<A> extends Box<ArrayList<A>> { } public class Main { public static void main(String[] args) { NumBox<? super String> b = null; } }`],
  ["a type argument above everything", `import java.util.*; class NumBox<T extends Number> { T value; } class Sorted<T extends Comparable<T>> { T value; } class Box<T> { T v; } class Lists<A> extends Box<ArrayList<A>> { } public class Main { public static void main(String[] args) { NumBox<? super Object> b = null; } }`],
  ["a type argument above a type without an order", `import java.util.*; class NumBox<T extends Number> { T value; } class Sorted<T extends Comparable<T>> { T value; } class Box<T> { T v; } class Lists<A> extends Box<ArrayList<A>> { } public class Main { public static void main(String[] args) { Sorted<? super Object> b = null; } }`],
  ["raw type arguments for a list of strings", `import java.util.*; class NumBox<T extends Number> { T value; } class Sorted<T extends Comparable<T>> { T value; } class Box<T> { T v; } class Lists<A> extends Box<ArrayList<A>> { } public class Main { public static void main(String[] args) { ArrayList<ArrayList> raw = new ArrayList<>(); ArrayList<ArrayList<String>> list = raw; } }`],
  ["a list of strings lists as a list of raw lists", `import java.util.*; class NumBox<T extends Number> { T value; } class Sorted<T extends Comparable<T>> { T value; } class Box<T> { T v; } class Lists<A> extends Box<ArrayList<A>> { } public class Main { public static void main(String[] args) { ArrayList<ArrayList<String>> list = new ArrayList<>(); ArrayList<ArrayList> raw = list; } }`],
  ["instanceof with more than a raw type argument tells", `import java.util.*; class NumBox<T extends Number> { T value; } class Sorted<T extends Comparable<T>> { T value; } class Box<T> { T v; } class Lists<A> extends Box<ArrayList<A>> { } public class Main { public static void main(String[] args) { Box<ArrayList> b = null; System.out.println(b instanceof Lists<String>); } }`],
  ["a cast from a raw type argument", `import java.util.*; class NumBox<T extends Number> { T value; } class Sorted<T extends Comparable<T>> { T value; } class Box<T> { T v; } class Lists<A> extends Box<ArrayList<A>> { } public class Main { public static void main(String[] args) { Box<ArrayList> b = null; Lists<String> l = (Lists<String>) b; } }`],
  ["the values of two different inner classes as one of them", `import java.util.*; class Chain<T> { class Node { T value; } Node first; } class Pick { static <E> E pick(E a, E b) { return b; } } public class Main { public static void main(String[] args) { Chain<String>.Node n = Pick.pick(new Chain<String>().first, new Chain<Integer>().first); } }`],
  ["a list of texts for var with the list of a NumBox<?>", `import java.util.*; class NumBox<T extends Number> { ArrayList<T> list; T value; } class NumberLists<A extends ArrayList<B>, B extends Number> { A list; } class Tree<T extends ArrayList<T>> { ArrayList<T> trees; } public class Main { public static void main(String[] args) { NumBox<?> w = new NumBox<Integer>(); var list = w.list; list = new ArrayList<String>(); } }`],
  ["a list of texts for var with the list of a NumBox<? extends Object>", `import java.util.*; class NumBox<T extends Number> { ArrayList<T> list; T value; } class NumberLists<A extends ArrayList<B>, B extends Number> { A list; } class Tree<T extends ArrayList<T>> { ArrayList<T> trees; } public class Main { public static void main(String[] args) { NumBox<? extends Object> w = new NumBox<Integer>(); var list = w.list; list = new ArrayList<String>(); } }`],
  ["a list of objects for var with the list of a NumBox<? super Integer>", `import java.util.*; class NumBox<T extends Number> { ArrayList<T> list; T value; } class NumberLists<A extends ArrayList<B>, B extends Number> { A list; } class Tree<T extends ArrayList<T>> { ArrayList<T> trees; } public class Main { public static void main(String[] args) { NumBox<? super Integer> w = new NumBox<Number>(); var list = w.list; list = new ArrayList<Object>(); } }`],
  ["a list of texts for var with the list of a NumberLists<?, ?>", `import java.util.*; class NumBox<T extends Number> { ArrayList<T> list; T value; } class NumberLists<A extends ArrayList<B>, B extends Number> { A list; } class Tree<T extends ArrayList<T>> { ArrayList<T> trees; } public class Main { public static void main(String[] args) { NumberLists<?, ?> w = new NumberLists<ArrayList<Integer>, Integer>(); var list = w.list; list = new ArrayList<String>(); } }`],
  ["a list of texts for var in a loop", `import java.util.*; class NumBox<T extends Number> { ArrayList<T> list; T value; } class NumberLists<A extends ArrayList<B>, B extends Number> { A list; } class Tree<T extends ArrayList<T>> { ArrayList<T> trees; } public class Main { public static void main(String[] args) { ArrayList<NumBox<?>> boxes = new ArrayList<>(); for (var box : boxes) { var list = box.list; list = new ArrayList<String>(); } } }`],
  ["a list of texts for var with the lists of a Tree<?>", `import java.util.*; class NumBox<T extends Number> { ArrayList<T> list; T value; } class NumberLists<A extends ArrayList<B>, B extends Number> { A list; } class Tree<T extends ArrayList<T>> { ArrayList<T> trees; } public class Main { public static void main(String[] args) { Tree<?> w = null; var trees = w.trees; trees = new ArrayList<String>(); } }`],
  ["a number for the var of a loop over lists of numbers", `import java.util.*; class NumBox<T extends Number> { ArrayList<T> list; T value; } class NumberLists<A extends ArrayList<B>, B extends Number> { A list; } class Tree<T extends ArrayList<T>> { ArrayList<T> trees; } public class Main { public static void main(String[] args) { NumBox<?> w = new NumBox<Integer>(); for (var n : w.list) { n = "a"; } } }`],
  ["a list of texts for var with the lists above those of an Outer<?>", `import java.util.*; class Box<T> { T value; } class Outer<T> { ArrayList<? super ArrayList<T>> above = new ArrayList<>(); ArrayList<? super Box<T>> boxes = new ArrayList<>(); ArrayList<ArrayList<T>> lists = new ArrayList<>(); ArrayList<ArrayList<? super T>> takers = new ArrayList<>(); ArrayList<ArrayList<? extends T>> givers = new ArrayList<>(); Box<Box<T>> nested = new Box<>(); HashMap<String, ArrayList<T>> byName = new HashMap<>(); } class NumOuter<T extends Number> { ArrayList<? super ArrayList<T>> above = new ArrayList<>(); } public class Main { public static void main(String[] args) { Outer<?> o = new Outer<Integer>(); var above = o.above; above.add(new ArrayList<String>()); } }`],
  ["a list of texts for var with the lists above those of a NumOuter<?>", `import java.util.*; class Box<T> { T value; } class Outer<T> { ArrayList<? super ArrayList<T>> above = new ArrayList<>(); ArrayList<? super Box<T>> boxes = new ArrayList<>(); ArrayList<ArrayList<T>> lists = new ArrayList<>(); ArrayList<ArrayList<? super T>> takers = new ArrayList<>(); ArrayList<ArrayList<? extends T>> givers = new ArrayList<>(); Box<Box<T>> nested = new Box<>(); HashMap<String, ArrayList<T>> byName = new HashMap<>(); } class NumOuter<T extends Number> { ArrayList<? super ArrayList<T>> above = new ArrayList<>(); } public class Main { public static void main(String[] args) { NumOuter<?> o = new NumOuter<Integer>(); var above = o.above; above.add(new ArrayList<String>()); } }`],
  ["a box of a text for var with the boxes above those of an Outer<?>", `import java.util.*; class Box<T> { T value; } class Outer<T> { ArrayList<? super ArrayList<T>> above = new ArrayList<>(); ArrayList<? super Box<T>> boxes = new ArrayList<>(); ArrayList<ArrayList<T>> lists = new ArrayList<>(); ArrayList<ArrayList<? super T>> takers = new ArrayList<>(); ArrayList<ArrayList<? extends T>> givers = new ArrayList<>(); Box<Box<T>> nested = new Box<>(); HashMap<String, ArrayList<T>> byName = new HashMap<>(); } class NumOuter<T extends Number> { ArrayList<? super ArrayList<T>> above = new ArrayList<>(); } public class Main { public static void main(String[] args) { Outer<?> o = new Outer<Integer>(); var boxes = o.boxes; boxes.add(new Box<String>()); } }`],
  ["a box of a text for the boxes above those of an Outer<?>", `import java.util.*; class Box<T> { T value; } class Outer<T> { ArrayList<? super ArrayList<T>> above = new ArrayList<>(); ArrayList<? super Box<T>> boxes = new ArrayList<>(); ArrayList<ArrayList<T>> lists = new ArrayList<>(); ArrayList<ArrayList<? super T>> takers = new ArrayList<>(); ArrayList<ArrayList<? extends T>> givers = new ArrayList<>(); Box<Box<T>> nested = new Box<>(); HashMap<String, ArrayList<T>> byName = new HashMap<>(); } class NumOuter<T extends Number> { ArrayList<? super ArrayList<T>> above = new ArrayList<>(); } public class Main { public static void main(String[] args) { Outer<?> o = new Outer<Integer>(); o.boxes.add(new Box<String>()); } }`],
  ["a list of texts for the lists of an Outer<?>", `import java.util.*; class Box<T> { T value; } class Outer<T> { ArrayList<? super ArrayList<T>> above = new ArrayList<>(); ArrayList<? super Box<T>> boxes = new ArrayList<>(); ArrayList<ArrayList<T>> lists = new ArrayList<>(); ArrayList<ArrayList<? super T>> takers = new ArrayList<>(); ArrayList<ArrayList<? extends T>> givers = new ArrayList<>(); Box<Box<T>> nested = new Box<>(); HashMap<String, ArrayList<T>> byName = new HashMap<>(); } class NumOuter<T extends Number> { ArrayList<? super ArrayList<T>> above = new ArrayList<>(); } public class Main { public static void main(String[] args) { Outer<?> o = new Outer<Integer>(); o.lists.add(new ArrayList<String>()); } }`],
  ["a list of the same Outer<?>", `import java.util.*; class Box<T> { T value; } class Outer<T> { ArrayList<? super ArrayList<T>> above = new ArrayList<>(); ArrayList<? super Box<T>> boxes = new ArrayList<>(); ArrayList<ArrayList<T>> lists = new ArrayList<>(); ArrayList<ArrayList<? super T>> takers = new ArrayList<>(); ArrayList<ArrayList<? extends T>> givers = new ArrayList<>(); Box<Box<T>> nested = new Box<>(); HashMap<String, ArrayList<T>> byName = new HashMap<>(); } class NumOuter<T extends Number> { ArrayList<? super ArrayList<T>> above = new ArrayList<>(); } public class Main { public static void main(String[] args) { Outer<?> o = new Outer<Integer>(); o.lists.add(o.lists.get(0)); } }`],
  ["a named list of texts for the lists of an Outer<?>", `import java.util.*; class Box<T> { T value; } class Outer<T> { ArrayList<? super ArrayList<T>> above = new ArrayList<>(); ArrayList<? super Box<T>> boxes = new ArrayList<>(); ArrayList<ArrayList<T>> lists = new ArrayList<>(); ArrayList<ArrayList<? super T>> takers = new ArrayList<>(); ArrayList<ArrayList<? extends T>> givers = new ArrayList<>(); Box<Box<T>> nested = new Box<>(); HashMap<String, ArrayList<T>> byName = new HashMap<>(); } class NumOuter<T extends Number> { ArrayList<? super ArrayList<T>> above = new ArrayList<>(); } public class Main { public static void main(String[] args) { Outer<?> o = new Outer<Integer>(); o.byName.put("a", new ArrayList<String>()); } }`],
  ["a box of a text in the box of an Outer<?>", `import java.util.*; class Box<T> { T value; } class Outer<T> { ArrayList<? super ArrayList<T>> above = new ArrayList<>(); ArrayList<? super Box<T>> boxes = new ArrayList<>(); ArrayList<ArrayList<T>> lists = new ArrayList<>(); ArrayList<ArrayList<? super T>> takers = new ArrayList<>(); ArrayList<ArrayList<? extends T>> givers = new ArrayList<>(); Box<Box<T>> nested = new Box<>(); HashMap<String, ArrayList<T>> byName = new HashMap<>(); } class NumOuter<T extends Number> { ArrayList<? super ArrayList<T>> above = new ArrayList<>(); } public class Main { public static void main(String[] args) { Outer<?> o = new Outer<Integer>(); o.nested.value = new Box<String>(); } }`],
  ["a list of numbers for lists that take what an Outer<?> has", `import java.util.*; class Box<T> { T value; } class Outer<T> { ArrayList<? super ArrayList<T>> above = new ArrayList<>(); ArrayList<? super Box<T>> boxes = new ArrayList<>(); ArrayList<ArrayList<T>> lists = new ArrayList<>(); ArrayList<ArrayList<? super T>> takers = new ArrayList<>(); ArrayList<ArrayList<? extends T>> givers = new ArrayList<>(); Box<Box<T>> nested = new Box<>(); HashMap<String, ArrayList<T>> byName = new HashMap<>(); } class NumOuter<T extends Number> { ArrayList<? super ArrayList<T>> above = new ArrayList<>(); } public class Main { public static void main(String[] args) { Outer<?> o = new Outer<Integer>(); o.takers.add(new ArrayList<Integer>()); } }`],
  ["a list of numbers for var with lists that take what an Outer<?> has", `import java.util.*; class Box<T> { T value; } class Outer<T> { ArrayList<? super ArrayList<T>> above = new ArrayList<>(); ArrayList<? super Box<T>> boxes = new ArrayList<>(); ArrayList<ArrayList<T>> lists = new ArrayList<>(); ArrayList<ArrayList<? super T>> takers = new ArrayList<>(); ArrayList<ArrayList<? extends T>> givers = new ArrayList<>(); Box<Box<T>> nested = new Box<>(); HashMap<String, ArrayList<T>> byName = new HashMap<>(); } class NumOuter<T extends Number> { ArrayList<? super ArrayList<T>> above = new ArrayList<>(); } public class Main { public static void main(String[] args) { Outer<?> o = new Outer<Integer>(); var takers = o.takers; takers.add(new ArrayList<Integer>()); } }`],
  ["a list of integers for lists that take what an Outer<? super Integer> has", `import java.util.*; class Box<T> { T value; } class Outer<T> { ArrayList<? super ArrayList<T>> above = new ArrayList<>(); ArrayList<? super Box<T>> boxes = new ArrayList<>(); ArrayList<ArrayList<T>> lists = new ArrayList<>(); ArrayList<ArrayList<? super T>> takers = new ArrayList<>(); ArrayList<ArrayList<? extends T>> givers = new ArrayList<>(); Box<Box<T>> nested = new Box<>(); HashMap<String, ArrayList<T>> byName = new HashMap<>(); } class NumOuter<T extends Number> { ArrayList<? super ArrayList<T>> above = new ArrayList<>(); } public class Main { public static void main(String[] args) { Outer<? super Integer> o = new Outer<Number>(); o.takers.add(new ArrayList<Integer>()); } }`],
  ["a list of texts for lists that give what an Outer<? super Integer> has", `import java.util.*; class Box<T> { T value; } class Outer<T> { ArrayList<? super ArrayList<T>> above = new ArrayList<>(); ArrayList<? super Box<T>> boxes = new ArrayList<>(); ArrayList<ArrayList<T>> lists = new ArrayList<>(); ArrayList<ArrayList<? super T>> takers = new ArrayList<>(); ArrayList<ArrayList<? extends T>> givers = new ArrayList<>(); Box<Box<T>> nested = new Box<>(); HashMap<String, ArrayList<T>> byName = new HashMap<>(); } class NumOuter<T extends Number> { ArrayList<? super ArrayList<T>> above = new ArrayList<>(); } public class Main { public static void main(String[] args) { Outer<? super Integer> o = new Outer<Number>(); o.givers.add(new ArrayList<String>()); } }`],
  ["an inherited method with another return type for an interface", `import java.util.*; class Base { public Comparable<Integer> f(ArrayList x) { return 7; } } interface Face { Comparable<String> f(ArrayList<String> x); } class Sub extends Base implements Face { } public class Main { public static void main(String[] args) {  } }`],
];

/** Statements with results like `ArrayList<?>` that neither Java nor the workshop accept. */
const UNKNOWN_TYPE_COMPILE_ERRORS: readonly string[] = [
  "var both = pick(strings, ints); pair(both, both);",
  "pair(pick(strings, ints), pick(strings, ints));",
  "pair(same(any), same(any));",
  "Runnable r = () -> pair(call(anyList), call(anyList));",
  "size(strings.isEmpty() ? some : call(someAnimals));",
  'same(any).add("a");',
  "same(some).add(dog);",
  "pick(dogs, cats).add(dog);",
  'open(of(any)).add("a");',
  'put(call(anyList), "a");',
  "put(same(some), dog);",
  "first(pick(strings, ints)).length();",
  "Dog d = first(pick(dogs, cats));",
  "ArrayList<Animal> l = sameList(pick(dogs, cats));",
  "ArrayList<Animal> l = same(call(someAnimals));",
  "ArrayList<? extends Animal> l = sameList(pick(dogs, strings));",
  "ArrayList<Dog> l = view(dogs);",
  "view(dogs).add(dog);",
  "animals(pick(dogs, strings));",
  "animals(call(anyList));",
  "size(pick(dogs, sameList(cats)));",
  "Box<?> box = same(number); box.set(box.get());",
  "same(number).set(5);",
  "of(open(number)).set(5);",
  "of(5).set(pick(5, 2.5));",
  "Box<ArrayList<Object>> box = of(pick(strings, ints));",
  "Comparator<String> c = back(pick(byText, byNumber));",
  "long n = pick(1, 2L);",
  "lists(() -> pick(dogs, cats));",
  "lists(() -> { return pick(dogs, cats); });",
  "Box<? extends String[]> texts = null; of(open(texts)).set(new String[1]);",
];

const ALL_DIFFERENTIAL_CASES: readonly DifferentialCase[] = [
  ...DIFFERENTIAL_CASES,
  ...TEXT_DIFFERENTIAL_CASES,
  ...LANGUAGE_DIFFERENTIAL_CASES,
  ...PROGRAM_CASES,
  ...FUNCTION_PLACE_ERRORS.map((declaration) => ({
    name: `functions: ${declaration} does not compile`,
    files: [
      {
        name: "Main.java",
        source: `import java.util.function.*;
          class Base { Base() { } Base(Runnable r) { } Base(Supplier<Object> r, int x) { } int m() { return 1; } }
          ${declaration}
          public class Main { public static void main(String[] args) { } }`,
      },
    ],
    expectCompileError: true,
    withLibrary: true,
  })),
  ...FUNCTION_COMPILE_ERRORS.map((statements) => ({
    name: `functions: ${statements} does not compile`,
    files: [
      {
        name: "Main.java",
        source: `import java.util.*; import java.util.function.*;
          interface Two { void a(); void b(); }
          interface Same { <T> T f(T t); }
          abstract class Abs { abstract int f(int a); }
          class P { P(int x) { } int x() { return 1; } static int st(P p) { return 1; } }
          interface TextUser { void use(String s); }
          interface Source<T extends Number> { T get(); }
          interface Texts<A, B> { String go(A a, B b); }
          interface FromInteger { String go(Integer a); }
          interface FromBoth { Object go(Integer a, String b); }
          class Statics { static int one(int a) { return a; } static void many(int a, String b) { } void many(int... a) { } }
          interface Pair<A, B extends A> { B other(A a); }
          interface TextOrder { Comparator<String> get(); }
          class Ranked<T extends Comparable<T>> { T best; }
          class Holder<T> { T value; void copy(Holder<T> other) { value = other.value; } T get() { return value; } static <U> U first(Holder<U> h) { return h.value; } }
          class Animal { String name() { return "a"; } }
          class Dog extends Animal { }
          public class Main {
            int field = 1;
            static void take(Object o) { }
            static void over(Consumer<String> c) { }
            static void over(Function<String, Integer> f) { }
            static void open() throws Exception { }
            static void unclear(Consumer<? super Integer> c) { }
            static void unclear(TextUser c) { }
            static void both(Consumer<String> c) { }
            static void both(Runnable r) { }
            static void fixed(Function<String, ?> f) { }
            static void fixed(FromInteger f) { }
            static void fixed(Texts<String, ?> f) { }
            static void fixed(FromBoth f) { }
            static void open(Function<?, ?> f) { }
            static void open(Consumer<?> c) { }
            static void natural(Supplier<Comparator<String>> s) { }
            static void natural(TextOrder s) { }
            static void order(Supplier<Comparator<Integer>> s) { }
            static void order(TextOrder s) { }
            static <T> void change(ArrayList<T> l, UnaryOperator<T> f) { }
            static <T> void mix(ArrayList<T> a, ArrayList<T> b) { }
            static <T> void sorted(Comparator<T> c) { }
            static <T> T last(T a, T b) { return b; }
            static <A, B> Function<A, B> wrap(Function<A, B> f) { return f; }
            static <A, B> B run(A a, Function<? super A, ? extends B> f) { return f.apply(a); }
            static <A, B> ArrayList<B> all(ArrayList<A> l, Function<A, B> f) { return new ArrayList<B>(); }
            public static void main(String[] args) { ${statements} }
          }`,
      },
    ],
    expectCompileError: true,
    withLibrary: true,
  })),
  ...UNKNOWN_TYPE_COMPILE_ERRORS.map((statements) => ({
    name: `unknown types: ${statements} does not compile`,
    files: [
      {
        name: "Main.java",
        source: `import java.util.*; import java.util.function.*;
          class Animal { }
          class Dog extends Animal { }
          class Cat extends Animal { }
          class Box<T> { T value; Box(T value) { this.value = value; } T get() { return value; } void set(T value) { this.value = value; } }
          public class Main {
            static ArrayList<String> strings; static ArrayList<Integer> ints; static ArrayList<Dog> dogs; static ArrayList<Cat> cats;
            static ArrayList<?> any; static ArrayList<? extends Animal> some; static Box<? extends Integer> number; static Dog dog;
            static Supplier<ArrayList<?>> anyList; static Supplier<ArrayList<? extends Animal>> someAnimals;
            static Comparator<String> byText; static Comparator<Integer> byNumber;
            static <T> T pick(T a, T b) { return b; }
            static <T> T same(T x) { return x; }
            static <T> T call(Supplier<T> s) { return s.get(); }
            static <T> Box<T> of(T x) { return new Box<>(x); }
            static <T> T open(Box<T> box) { return box.get(); }
            static <T> T first(ArrayList<T> l) { return l.get(0); }
            static <T> ArrayList<T> sameList(ArrayList<T> l) { return l; }
            static <T> ArrayList<? extends T> view(ArrayList<T> l) { return l; }
            static <T> Comparator<T> back(Comparator<T> c) { return c.reversed(); }
            static <T> void size(ArrayList<T> l) { }
            static <T> void lists(Supplier<ArrayList<T>> s) { }
            static <T extends Animal> void animals(ArrayList<T> l) { }
            static <T> void pair(ArrayList<T> a, ArrayList<T> b) { }
            static <T> void put(ArrayList<T> l, T x) { }
            public static void main(String[] args) { ${statements} }
          }`,
      },
    ],
    expectCompileError: true,
    withLibrary: true,
  })),
  ...TYPE_CASES,
  ...OWN_NAME_CASES,
  CONSTANTS_ACROSS_FILES,
  CONSTANTS_OF_LATER_CLASSES,
  ...GENERICS_COMPILE_ERROR_CASES.map(([name, source]) => ({
    name: `generics: ${name} does not compile`,
    files: [{ name: "Main.java", source }],
    expectCompileError: true,
    withLibrary: true,
  })),
];

/**
 * What real Java prints for each case that runs to the end. Machines without a JDK (such as the
 * CI) check the engine against this file; with a JDK the file itself is checked, too. To add or
 * change cases, let Java write it: `OIDE_UPDATE_JAVA_ORACLE=1 pnpm test oracle-differential`.
 */
const EXPECTED_OUTPUT_FILE = join(
  dirname(fileURLToPath(import.meta.url)),
  "oracle-differential.expected.json",
);
const UPDATE_EXPECTED_OUTPUT = process.env.OIDE_UPDATE_JAVA_ORACLE === "1";
const expectedOutput: Record<string, string> = UPDATE_EXPECTED_OUTPUT
  ? {}
  : JSON.parse(readFileSync(EXPECTED_OUTPUT_FILE, "utf8"));

describe("End-to-End Java-to-Bytecode Execution & OpenJDK 25 Differential Oracle", { timeout: ORACLE_TIMEOUT_MS }, () => {
  const oracleAvailable = isJavaOracleAvailable();
  const jdkInfo = resolveLocalJdk();
  const oracle = oracleAvailable ? new WarmJavaOracle() : null;
  let totalOracleMs = 0;
  let oracleCasesRun = 0;

  beforeAll(async () => {
    if (UPDATE_EXPECTED_OUTPUT && (jdkInfo?.majorVersion ?? 0) < 25) {
      throw new Error("Updating the expected outputs needs a JDK 25 or newer.");
    }
    if (oracle !== null) {
      await oracle.start();
    }
  }, ORACLE_TIMEOUT_MS);

  afterAll(async () => {
    if (oracle !== null) {
      await oracle.stop();
      if (UPDATE_EXPECTED_OUTPUT) {
        writeFileSync(EXPECTED_OUTPUT_FILE, `${JSON.stringify(expectedOutput, null, 2)}\n`);
      }
      // eslint-disable-next-line no-console
      console.info(
        `[java-oracle] OpenJDK ${jdkInfo?.majorVersion ?? "?"}: ${oracleCasesRun} differential cases verified in ${totalOracleMs.toFixed(1)} ms (${(totalOracleMs / Math.max(1, oracleCasesRun)).toFixed(1)} ms/case)`,
      );
    }
  });

  it("has an expected output for exactly the cases that run to the end", () => {
    const names = ALL_DIFFERENTIAL_CASES.map((tc) => tc.name);
    expect(new Set(names).size).toBe(names.length);
    if (UPDATE_EXPECTED_OUTPUT) return;
    expect(Object.keys(expectedOutput)).toEqual(
      ALL_DIFFERENTIAL_CASES.filter(
        (tc) => !tc.expectCompileError && tc.expectException === undefined,
      ).map((tc) => tc.name),
    );
  });

  for (const tc of ALL_DIFFERENTIAL_CASES) {
    it(tc.name, async () => {
      // First check the expectation against real Java, if there is one on this machine.
      const release = tc.compactSource ? "25" : "21";
      if (oracle !== null && (jdkInfo?.majorVersion ?? 0) >= Number(release)) {
        const oracleRes = await oracle.runCase({
          files: tc.files,
          mainClass: tc.mainClass ?? "Main",
          release,
        });
        totalOracleMs += oracleRes.elapsedMs;
        oracleCasesRun += 1;

        expect(oracleRes.compiled, oracleRes.diagnostics.join("\n")).toBe(!tc.expectCompileError);
        if (!tc.expectCompileError) {
          expect(oracleRes.exception).toBe(tc.expectException ?? null);
          if (tc.expectException === undefined) {
            if (UPDATE_EXPECTED_OUTPUT) expectedOutput[tc.name] = oracleRes.stdout;
            expect(expectedOutput[tc.name], "expected output differs from Java").toBe(oracleRes.stdout);
          }
        }
      }

      const inputs = tc.files.map((f) => ({ uri: `ws:///${f.name}`, source: f.source }));
      const run = tc.withLibrary ? compileAndRunJavaWithStdlib : compileAndRunJava;
      const engineRes = run(inputs, {
        compilationMode: tc.compactSource ? "compact_source" : "standard",
      });

      if (tc.expectCompileError) {
        expect(engineRes.compiled).toBe(false);
        expect(engineRes.exitStatus).toBe("compile_error");
        // What only the compiler rejects is not marked in the editor.
        expect(analyzeProgram([...(tc.withLibrary ? getStdlibSources(inputs) : []), ...inputs]).hasErrors).toBe(true);
      } else if (tc.expectException) {
        expect(engineRes.compiled, JSON.stringify(engineRes.diagnostics)).toBe(true);
        expect(engineRes.exitStatus).toBe("trap");
        expect(engineRes.trap?.kind).toBe(tc.expectException);
      } else {
        expect(engineRes.compiled, JSON.stringify(engineRes.diagnostics)).toBe(true);
        expect(engineRes.trap ?? null).toBeNull();
        expect(engineRes.exitStatus).toBe("ok");
        expect(engineRes.stdout).toBe(expectedOutput[tc.name]);
      }
    });
  }

  it("supports real Java source code Time-Travel (runDebug + stepBack rewinds heap fields & registers)", () => {
    const source = `
      class Box {
        static int total = 0;
        int count = 0;
        void bump(int n) {
          for (int i = 0; i < n; i++) {
            count = count + 1;
            total = total + 10;
          }
        }
      }
      public class Main {
        public static void main(String[] args) {
          Box b = new Box();
          b.bump(5);
          System.out.println(b.count + ":" + Box.total);
        }
      }
    `;

    const res = compileAndRunJava(source, { debug: true, deltaRingCapacity: 16_384 });
    expect(res.compiled).toBe(true);
    expect(res.exitStatus).toBe("ok");
    expect(res.stdout).toBe("5:50\n");
    expect(res.vm).toBeDefined();

    const vm = res.vm!;
    const finalSteps = vm.executedSteps;
    expect(finalSteps).toBeGreaterThan(20);

    // Find the allocated Box heap object and verify its final `count` field is 5
    const boxClassId = res.artifact!.classNamesById.indexOf("Box");
    expect(boxClassId).toBeGreaterThanOrEqual(2);

    let boxObjId = -1;
    for (let id = 1; id < 64; id++) {
      const rec = vm.heap.get(id);
      if (rec !== null && rec.kind === HeapRecordKind.OBJECT && rec.classId === boxClassId) {
        boxObjId = id;
        break;
      }
    }
    expect(boxObjId).toBeGreaterThan(0);

    const readBoxCount = (): number => {
      const rec = vm.heap.get(boxObjId);
      if (rec === null || rec.kind !== HeapRecordKind.OBJECT) return -1;
      return rec.fieldsNum[0]! | 0;
    };

    expect(readBoxCount()).toBe(5);

    // Step backward until `box.count` rewinds through 4 -> 3 -> 2 -> 1 -> 0!
    const observedCounts = new Set<number>([readBoxCount()]);
    let rewound = 0;
    while (vm.stepBack() && rewound < finalSteps) {
      rewound++;
      observedCounts.add(readBoxCount());
    }

    expect(rewound).toBe(finalSteps);
    expect(observedCounts.has(5)).toBe(true);
    expect(observedCounts.has(4)).toBe(true);
    expect(observedCounts.has(3)).toBe(true);
    expect(observedCounts.has(2)).toBe(true);
    expect(observedCounts.has(1)).toBe(true);
    expect(observedCounts.has(0)).toBe(true);
    expect(vm.executedSteps).toBe(0);
  });

  it("rewinds long[] heap mutations cleanly during Time-Travel stepBack()", () => {
    const source = `
      public class Main {
        public static void main(String[] args) {
          long[] a = new long[2];
          a[0] = 1_000_000_000_000L;
          a[0] = 2_000_000_000_000L;
          System.out.println(a[0]);
        }
      }
    `;
    const res = compileAndRunJava(source, { debug: true, deltaRingCapacity: 16_384 });
    expect(res.compiled).toBe(true);
    expect(res.exitStatus).toBe("ok");
    expect(res.stdout).toBe("2000000000000\n");

    const vm = res.vm!;
    let longArrId = -1;
    for (let id = 1; id < 64; id++) {
      const rec = vm.heap.get(id);
      if (rec !== null && rec.kind === HeapRecordKind.LONG_ARRAY) {
        longArrId = id;
        break;
      }
    }
    expect(longArrId).toBeGreaterThan(0);

    const readSlot0 = (): bigint => {
      const rec = vm.heap.get(longArrId);
      if (rec === null || rec.kind !== HeapRecordKind.LONG_ARRAY) return -1n;
      return rec.data[0]!;
    };

    const seen = new Set<bigint>([readSlot0()]);
    while (vm.stepBack()) {
      seen.add(readSlot0());
    }
    expect(seen.has(2_000_000_000_000n)).toBe(true);
    expect(seen.has(1_000_000_000_000n)).toBe(true);
    expect(seen.has(0n)).toBe(true);
  });

  it("enforces Clean-Room, zero-Node, zero-eval, zero-const-enum, and strict acyclic DAG invariants", () => {
    const srcRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    const allowedImports: Record<string, readonly string[]> = {
      contracts: [],
      syntax: ["contracts"],
      semantics: ["contracts", "syntax"],
      bytecode: ["contracts"],
      vm: ["contracts", "bytecode"],
      compiler: ["contracts", "syntax", "semantics", "bytecode", "vm"],
    };

    for (const [layer, allowed] of Object.entries(allowedImports)) {
      const layerDir = join(srcRoot, layer);
      const files = readdirSync(layerDir).filter(
        (f) => f.endsWith(".ts") && !f.endsWith(".test.ts"),
      );
      for (const file of files) {
        const content = readFileSync(join(layerDir, file), "utf8");
        expect(content, `${layer}/${file} must not import node:*`).not.toMatch(/from\s+["']node:/);
        expect(content, `${layer}/${file} must not use eval()`).not.toMatch(/\beval\s*\(/);
        expect(content, `${layer}/${file} must not use const enum`).not.toMatch(
          /^\s*(?:export\s+)?const\s+enum\b/m,
        );
        expect(content, `${layer}/${file} must not import tools/java-oracle`).not.toContain(
          "java-oracle",
        );

        const crossLayerMatches = content.matchAll(/from\s+["']\.\.\/([a-z-]+)\//g);
        for (const m of crossLayerMatches) {
          const targetLayer = m[1]!;
          expect(
            allowed,
            `DAG violation: ${layer}/${file} imports ../${targetLayer}/`,
          ).toContain(targetLayer);
        }
      }
    }
  });
});
