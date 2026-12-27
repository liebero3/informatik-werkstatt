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

const ALL_DIFFERENTIAL_CASES = [...DIFFERENTIAL_CASES, ...TEXT_DIFFERENTIAL_CASES];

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
      const engineRes = compileAndRunJava(inputs, {
        compilationMode: tc.compactSource ? "compact_source" : "standard",
      });

      if (tc.expectCompileError) {
        expect(engineRes.compiled).toBe(false);
        expect(engineRes.exitStatus).toBe("compile_error");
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
