import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  isJavaOracleAvailable,
  resolveLocalJdk,
  WarmJavaOracle,
  type OracleSourceFile,
} from "../../../../tools/java-oracle/oracle-client.js";
import { JavaLanguageService } from "../lsp/index.js";
import { analyzeProgram } from "../semantics/index.js";
import { compileAndRunJava } from "./run.js";

interface DifferentialCase {
  readonly name: string;
  readonly files: readonly OracleSourceFile[];
  readonly mainClass?: string;
  readonly expectCompileError?: boolean;
  readonly expectException?: string;
}

const JAVA21_DIFFERENTIAL_CASES: readonly DifferentialCase[] = [
  // 1. Record: accessors, toString, equals, hashCode, custom method, generic record
  {
    name: "01: record Point(int x, int y) — accessors, toString, equals, hashCode, custom method, generic Pair<A, B>",
    files: [
      {
        name: "Main.java",
        source: `
          record Point(int x, int y) {
            int distSq() {
              return x * x + y * y;
            }
          }

          record Pair<A, B>(A first, B second) {}

          public class Main {
            public static void main(String[] args) {
              Point p1 = new Point(3, 4);
              Point p2 = new Point(3, 4);
              Point p3 = new Point(5, 6);
              System.out.println(p1.x() + "," + p1.y());
              System.out.println(p1.toString());
              System.out.println(p1);
              System.out.println(p1.distSq());
              System.out.println(p1.equals(p2));
              System.out.println(p1.equals(p3));
              System.out.println(p1.equals(null));
              System.out.println(p1.equals("Point[x=3, y=4]"));
              System.out.println(p1.hashCode() == p2.hashCode());

              Pair<String, Integer> pair = new Pair<String, Integer>("answer", 42);
              Pair<String, Integer> pair2 = new Pair<String, Integer>("answer", 42);
              System.out.println(pair.first());
              System.out.println(pair.second());
              System.out.println(pair);
              System.out.println(pair.equals(pair2));
              System.out.println(pair.hashCode() == pair2.hashCode());
            }
          }
        `,
      },
    ],
  },

  // 2. Record with null & String fields, nested records, Double.NaN equality, compact constructor
  {
    name: "02: record with null/String fields, nested records, Double.NaN equals, and compact constructor",
    files: [
      {
        name: "Main.java",
        source: `
          record Person(String name, String city) {}
          record Measurement(double val) {}
          record PositivePoint(int x, int y) {
            public PositivePoint {
              if (x < 0) x = 0;
              if (y < 0) y = 0;
            }
          }
          record Wrapper(Person owner, PositivePoint pos) {}

          public class Main {
            public static void main(String[] args) {
              Person ada = new Person("Ada", null);
              Person ada2 = new Person("Ada", null);
              Person bob = new Person("Ada", "London");
              System.out.println(ada);
              System.out.println(ada.equals(ada2));
              System.out.println(ada.equals(bob));
              System.out.println(bob.equals(ada));

              Measurement m1 = new Measurement(0.0 / 0.0);
              Measurement m2 = new Measurement(0.0 / 0.0);
              Measurement m3 = new Measurement(1.5);
              System.out.println(m1.equals(m2));
              System.out.println(m1.equals(m3));
              System.out.println(m1.hashCode() == m2.hashCode());

              PositivePoint pp = new PositivePoint(-5, 7);
              System.out.println(pp);
              Wrapper w = new Wrapper(ada, pp);
              System.out.println(w);
            }
          }
        `,
      },
    ],
  },

  // 3. Compile-time rejection: class Sub extends Point (record is implicitly final)
  {
    name: "03: compile-time rejection of class extending a record",
    expectCompileError: true,
    files: [
      {
        name: "Main.java",
        source: `
          record Point(int x, int y) {}
          class Sub extends Point {
            Sub() { super(0, 0); }
          }
          public class Main {
            public static void main(String[] args) {}
          }
        `,
      },
    ],
  },

  // 4. Enum Direction: name(), ordinal(), toString(), values() defensive copy, valueOf(), switch stmt & expr
  {
    name: "04: enum Direction — name, ordinal, toString, values() defensive copy, valueOf, switch stmt & arrow expr",
    files: [
      {
        name: "Main.java",
        source: `
          enum Direction {
            NORTH, EAST, SOUTH, WEST
          }

          public class Main {
            static String describeArrow(Direction d) {
              return switch (d) {
                case NORTH -> "up";
                case EAST -> "right";
                case SOUTH -> "down";
                case WEST -> "left";
              };
            }

            static String describeStmt(Direction d) {
              String res = "";
              switch (d) {
                case NORTH:
                case SOUTH:
                  res = "vertical";
                  break;
                case EAST:
                case WEST:
                  res = "horizontal";
                  break;
              }
              return res;
            }

            public static void main(String[] args) {
              Direction d = Direction.EAST;
              System.out.println(d.name());
              System.out.println(d.ordinal());
              System.out.println(d.toString());
              System.out.println(d);
              System.out.println(Direction.valueOf("EAST") == Direction.EAST);
              System.out.println(Direction.valueOf("WEST").ordinal());

              Direction[] vals = Direction.values();
              System.out.println(vals.length);
              vals[0] = null;
              Direction[] fresh = Direction.values();
              for (Direction cur : fresh) {
                System.out.println(cur.ordinal() + ":" + cur.name() + ":" + describeArrow(cur) + ":" + describeStmt(cur));
              }
            }
          }
        `,
      },
    ],
  },

  // 5. Enum valueOf("INVALID") throws IllegalArgumentException
  {
    name: "05: enum Direction.valueOf(\"INVALID\") throws IllegalArgumentException",
    expectException: "IllegalArgumentException",
    files: [
      {
        name: "Main.java",
        source: `
          enum Direction { NORTH, EAST, SOUTH, WEST }
          public class Main {
            public static void main(String[] args) {
              Direction.valueOf("INVALID");
            }
          }
        `,
      },
    ],
  },

  // 6. Enum valueOf(null) throws NullPointerException
  {
    name: "06: enum Direction.valueOf(null) throws NullPointerException",
    expectException: "NullPointerException",
    files: [
      {
        name: "Main.java",
        source: `
          enum Direction { NORTH, EAST, SOUTH, WEST }
          public class Main {
            public static void main(String[] args) {
              Direction.valueOf(null);
            }
          }
        `,
      },
    ],
  },

  // 7. Enum with custom fields, constructor, methods, and custom toString() override
  {
    name: "07: enum Planet with custom fields, constructor, methods, and toString() override",
    files: [
      {
        name: "Main.java",
        source: `
          enum Planet {
            EARTH(5.97, 6371),
            MARS(0.64, 3390);

            private final double mass;
            private final int radiusKm;

            Planet(double mass, int radiusKm) {
              this.mass = mass;
              this.radiusKm = radiusKm;
            }

            public double getMass() {
              return mass;
            }

            public int getRadiusKm() {
              return radiusKm;
            }

            public String toString() {
              return name() + "(" + mass + "," + radiusKm + ")";
            }
          }

          public class Main {
            public static void main(String[] args) {
              for (Planet p : Planet.values()) {
                System.out.println(p.ordinal() + " " + p.name() + " " + p.getMass() + " " + p.getRadiusKm() + " " + p);
              }
              System.out.println(Planet.valueOf("MARS").getRadiusKm());
            }
          }
        `,
      },
    ],
  },

  // 8. Pattern matching for instanceof: basic, &&, record target, null, negated early-return
  {
    name: "08: instanceof pattern matching — basic, && guard, record pattern, null, negated early-return",
    files: [
      {
        name: "Main.java",
        source: `
          record Point(int x, int y) {}

          public class Main {
            static void printUpper(Object x) {
              if (!(x instanceof String s)) return;
              System.out.println("GUARD:" + s.toUpperCase());
            }

            static void inspect(Object o) {
              if (o instanceof String s && s.length() > 2) {
                System.out.println("LONG_STR:" + s + ":" + s.length());
              } else if (o instanceof String s) {
                System.out.println("SHORT_STR:" + s);
              } else if (o instanceof Point p) {
                System.out.println("POINT:" + p.x() + "," + p.y());
              } else {
                System.out.println("OTHER:" + o);
              }
            }

            public static void main(String[] args) {
              inspect("hello");
              inspect("hi");
              inspect(new Point(7, 8));
              inspect(null);
              printUpper("java");
              printUpper(null);
              printUpper(new Point(1, 2));

              Object n = null;
              boolean b = n instanceof String s && s.length() > 0;
              System.out.println("NULL_PAT:" + b);
            }
          }
        `,
      },
    ],
  },

  // 9. Pattern variable duplicate/shadowing rejection
  {
    name: "09: compile-time rejection of duplicate/shadowed instanceof pattern variable",
    expectCompileError: true,
    files: [
      {
        name: "Main.java",
        source: `
          public class Main {
            public static void main(String[] args) {
              String s = "existing";
              Object o = "other";
              if (o instanceof String s) {
                System.out.println(s);
              }
            }
          }
        `,
      },
    ],
  },

  // 10. Null enum switch selector (statement & expression) throws NullPointerException
  {
    name: "10: switch ((Direction) null) statement throws NullPointerException",
    expectException: "NullPointerException",
    files: [
      {
        name: "Main.java",
        source: `
          enum Direction { NORTH, EAST }
          public class Main {
            public static void main(String[] args) {
              Direction d = null;
              switch (d) {
                default -> System.out.println("unreachable");
              }
            }
          }
        `,
      },
    ],
  },
  {
    name: "11: switch ((Direction) null) expression throws NullPointerException",
    expectException: "NullPointerException",
    files: [
      {
        name: "Main.java",
        source: `
          enum Direction { NORTH, EAST }
          public class Main {
            public static void main(String[] args) {
              Direction d = null;
              int x = switch (d) {
                default -> 1;
              };
              System.out.println(x);
            }
          }
        `,
      },
    ],
  },

  // 12. Null String switch selector (statement & expression) throws NullPointerException
  {
    name: "12: switch ((String) null) statement throws NullPointerException",
    expectException: "NullPointerException",
    files: [
      {
        name: "Main.java",
        source: `
          public class Main {
            public static void main(String[] args) {
              String s = null;
              switch (s) {
                default -> System.out.println("unreachable");
              }
            }
          }
        `,
      },
    ],
  },
  {
    name: "13: switch ((String) null) expression throws NullPointerException",
    expectException: "NullPointerException",
    files: [
      {
        name: "Main.java",
        source: `
          public class Main {
            public static void main(String[] args) {
              String s = null;
              int x = switch (s) {
                default -> 1;
              };
              System.out.println(x);
            }
          }
        `,
      },
    ],
  },

  // 14. Pattern variable must NOT leak from braceless if/while body into enclosing scope
  {
    name: "14: compile-time rejection of pattern variable leaking out of braceless if body",
    expectCompileError: true,
    files: [
      {
        name: "Main.java",
        source: `
          public class Main {
            static void f(boolean flag, Object x) {
              if (flag) if (!(x instanceof String s)) return;
              System.out.println(s);
            }
            public static void main(String[] args) {
              f(true, "hi");
            }
          }
        `,
      },
    ],
  },

  // 15. Record long component hashCode matches OpenJDK Long.hashCode: (int)(v ^ (v >>> 32))
  {
    name: "15: record L(long v) hashCode matches OpenJDK 25.0.5 for 0L, 1L << 40, and -1L",
    files: [
      {
        name: "Main.java",
        source: `
          record L(long v) {}
          public class Main {
            public static void main(String[] args) {
              System.out.println(new L(0L).hashCode());
              System.out.println(new L(1L << 40).hashCode());
              System.out.println(new L(-1L).hashCode());
            }
          }
        `,
      },
    ],
  },
];

/** Every case compiles and runs in a real JVM, which takes several seconds on a busy machine. */
const ORACLE_TIMEOUT_MS = 30_000;

describe("Java 21 Records, Enums & instanceof Pattern Matching — OpenJDK 25.0.5 Differential Oracle", { timeout: ORACLE_TIMEOUT_MS }, () => {
  let oracle: WarmJavaOracle | null = null;
  let oracleCasesRun = 0;
  let totalOracleMs = 0;

  beforeAll(async () => {
    if (isJavaOracleAvailable()) {
      const jdk = resolveLocalJdk();
      if (jdk !== null) {
        oracle = new WarmJavaOracle();
        await oracle.start();
      }
    }
  });

  afterAll(async () => {
    if (oracle !== null) {
      await oracle.stop();
      console.log(
        `[java21-oracle] OpenJDK 25: ${oracleCasesRun} differential cases verified in ${totalOracleMs.toFixed(1)} ms (${(totalOracleMs / Math.max(1, oracleCasesRun)).toFixed(1)} ms/case)`,
      );
    }
  });

  for (const tc of JAVA21_DIFFERENTIAL_CASES) {
    it(tc.name, async () => {
      const inputs = tc.files.map((f) => ({ uri: `file:///${f.name}`, source: f.source }));
      const engineRes = compileAndRunJava(inputs);

      if (tc.expectCompileError) {
        expect(engineRes.compiled).toBe(false);
        expect(engineRes.diagnostics.some((d) => d.severity === "error")).toBe(true);
      } else if (tc.expectException) {
        expect(engineRes.compiled).toBe(true);
        expect(engineRes.exitStatus).toBe("trap");
        expect(engineRes.trap?.kind).toBe(tc.expectException);
      } else {
        expect(
          engineRes.compiled,
          `Compile failed with diagnostics: ${engineRes.diagnostics.map((d) => d.headline).join("; ")}`,
        ).toBe(true);
        expect(engineRes.exitStatus).toBe("ok");
      }

      if (oracle !== null) {
        const oracleRes = await oracle.runCase({
          files: tc.files,
          mainClass: tc.mainClass ?? "Main",
          release: "21",
        });
        totalOracleMs += oracleRes.elapsedMs;
        oracleCasesRun += 1;

        expect(engineRes.compiled).toBe(oracleRes.compiled);
        if (tc.expectException) {
          expect(oracleRes.exception).toBe(tc.expectException);
          expect(engineRes.trap?.kind).toBe(oracleRes.exception);
        } else if (!tc.expectCompileError) {
          expect(oracleRes.exception).toBeNull();
          expect(engineRes.stdout).toBe(oracleRes.stdout);
        }
      }
    });
  }

  it("emits clear German diagnostic J211 when a class extends a record", () => {
    const model = analyzeProgram([
      {
        uri: "file:///Main.java",
        source: `
          record Point(int x, int y) {}
          class Sub extends Point {}
        `,
      },
    ]);
    expect(model.hasErrors).toBe(true);
    const diag = model.diagnostics.find((d) => d.code === "J211");
    expect(diag).toBeDefined();
    expect(diag?.message).toContain("Record 'Point'");
  });

  it("provides LSP completions & hover for records, enums, and instanceof pattern variables", () => {
    const lsp = new JavaLanguageService();

    // 1. Record dot completions (`p.` -> `x`, `y`)
    const recordSrc = `
      record Point(int x, int y) {
        int distSq() { return x * x + y * y; }
      }
      public class Main {
        public static void main(String[] args) {
          Point p = new Point(1, 2);
          p.
        }
      }
    `;
    const pDotOffset = recordSrc.indexOf("p.") + 2;
    const recComps = lsp.getCompletions("file:///Main.java", recordSrc, pDotOffset);
    const recLabels = recComps.map((c) => c.label);
    expect(recLabels).toContain("x");
    expect(recLabels).toContain("y");
    expect(recLabels).toContain("distSq");

    // Record hover
    const pointDeclOffset = recordSrc.indexOf("Point(") + 1;
    const recHover = lsp.getHover("file:///Main.java", recordSrc, pointDeclOffset);
    expect(recHover?.signature).toContain("record Point(int x, int y)");

    // 2. Enum static completions (`Direction.` -> `NORTH`, `EAST`, `values`, `valueOf`)
    const enumSrc = `
      enum Direction { NORTH, EAST, SOUTH, WEST }
      public class Main {
        public static void main(String[] args) {
          Direction.
        }
      }
    `;
    const dirDotOffset = enumSrc.indexOf("Direction.") + "Direction.".length;
    const enumComps = lsp.getCompletions("file:///Main.java", enumSrc, dirDotOffset);
    const enumLabels = enumComps.map((c) => c.label);
    expect(enumLabels).toContain("NORTH");
    expect(enumLabels).toContain("EAST");
    expect(enumLabels).toContain("values");
    expect(enumLabels).toContain("valueOf");

    // EnumConstant declaration hover (`NORTH` inside `enum Direction { NORTH, EAST, ... }`)
    const northDeclOffset = enumSrc.indexOf("NORTH") + 1;
    const enumConstHover = lsp.getHover("file:///Main.java", enumSrc, northDeclOffset);
    expect(enumConstHover).not.toBeNull();
    expect(enumConstHover?.signature).toContain("Direction.NORTH");
    expect(enumConstHover?.typeName).toBe("Direction");

    // 3. instanceof pattern variable dot completions (`if (o instanceof String s) { s.` -> `length`, `toUpperCase`)
    const patSrc = `
      public class Main {
        public static void main(String[] args) {
          Object o = "hi";
          if (o instanceof String s) {
            s.
          }
        }
      }
    `;
    const sDotOffset = patSrc.indexOf("s.") + 2;
    const patComps = lsp.getCompletions("file:///Main.java", patSrc, sDotOffset);
    const patLabels = patComps.map((c) => c.label);
    expect(patLabels).toContain("length");
    expect(patLabels).toContain("toUpperCase");

    // Pattern variable hover
    const patHoverSrc = `
      public class Main {
        public static void main(String[] args) {
          Object o = "hi";
          if (o instanceof String s) {
            System.out.println(s.length());
          }
        }
      }
    `;
    const sUseOffset = patHoverSrc.indexOf("s.length()");
    const patHover = lsp.getHover("file:///Main.java", patHoverSrc, sUseOffset);
    expect(patHover?.typeName).toBe("String");
  });
});
