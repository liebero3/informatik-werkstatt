import { describe, expect, it } from "vitest";
import {
  continueJavaDebugSession,
  startJavaDebugSession,
  stepJavaDebugBack,
  stepJavaDebugForward,
  type DebugStepRecord,
  type JavaDebugSession,
} from "./java-debugger.js";
import { moveJavaBreakpoints } from "./JavaWorkspaceView.js";
import { executeJavaRequest } from "../workers/java-exec.worker.js";
import { WORKER_PROTOCOL_VERSION } from "../workers/protocol.js";

const MAIN = "ws:///Main.java";

function start(source: string, extraFiles: Readonly<Record<string, string>> = {}): JavaDebugSession {
  const started = startJavaDebugSession({
    source,
    uri: MAIN,
    extraFiles: Object.entries(extraFiles).map(([name, text]) => ({
      uri: `ws:///${name}`,
      source: text,
    })),
  });
  expect(started.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  return started.session!;
}

/** `Main:3` per step; steps in the middle of a line after a call are written as `Main:3<`. */
function format(rec: DebugStepRecord): string {
  const file = rec.uri?.replace("ws:///", "").replace(".java", "");
  return `${file}:${rec.line}${rec.returnedFrom !== null ? "<" : ""}`;
}

function runToEnd(session: JavaDebugSession, maxSteps = 200): string[] {
  let rec = session.steps[session.currentIndex]!;
  const out: string[] = [];
  while (!rec.halted) {
    out.push(format(rec));
    expect(out.length).toBeLessThan(maxSteps);
    rec = stepJavaDebugForward(session);
  }
  return out;
}

/** Lines in `Main.java` visited by a program whose `main` contains `body` starting on line 3. */
function linesOf(body: string, members = ""): string {
  const session = start(
    `public class Main {\n  public static void main(String[] args) {\n${body}\n  }\n${members}}\n`,
  );
  return runToEnd(session)
    .map((s) => s.replace("Main:", ""))
    .join(" ");
}

function variables(rec: DebugStepRecord): Record<string, string> {
  return Object.fromEntries(rec.variableDiffs.map((v) => [v.name, v.currentValue]));
}

describe("Java debugger follows the executed source lines (#183)", () => {
  it("example 1: only the branch that runs is visited", () => {
    const session = start(`public class Main {
  static int test(int n) {
    int r = 0;
    if (n > 5) {
      r = 1;
    } else {
      r = 2;
    }
    return r;
  }
  public static void main(String[] args) {
    int a = test(3);
    int b = test(9);
  }
}
`);
    expect(runToEnd(session)).toEqual([
      "Main:12",
      "Main:3", "Main:4", "Main:7", "Main:9",
      "Main:12<",
      "Main:13",
      "Main:3", "Main:4", "Main:5", "Main:9",
      "Main:13<",
      "Main:14",
    ]);
  });

  it("example 2: recursion descends and returns call by call with the right variables", () => {
    const session = start(`public class Main {
  static int hoehe(int n) {
    if (n == 0) {
      return 0;
    }
    int rest = hoehe(n - 1);
    return 1 + rest;
  }
  public static void main(String[] args) {
    System.out.println(hoehe(2));
  }
}
`);
    const seen: string[] = [];
    let rec = session.steps[0]!;
    while (!rec.halted) {
      const vars = Object.entries(variables(rec)).map(([k, v]) => `${k}=${v}`);
      seen.push([format(rec), ...vars].join(" "));
      rec = stepJavaDebugForward(session);
    }
    expect(seen).toEqual([
      "Main:10",
      "Main:3 n=2",
      "Main:6 n=2",
      "Main:3 n=1",
      "Main:6 n=1",
      "Main:3 n=0",
      "Main:4 n=0",
      "Main:6< n=1",
      "Main:7 n=1 rest=0",
      "Main:6< n=2",
      "Main:7 n=2 rest=1",
      "Main:10<",
      "Main:11",
    ]);
    expect(rec.stdout).toBe("2\n");
  });

  it("does not present the variables of a new recursive call as changes of the old one", () => {
    const session = start(`public class Main {
  static void zaehle(int n) {
    if (n > 0) {
      zaehle(n - 1);
    }
  }
  public static void main(String[] args) {
    zaehle(1);
    zaehle(5);
  }
}
`);
    const entered = [];
    let rec = session.steps[0]!;
    while (!rec.halted) {
      if (rec.line === 3) entered.push(...rec.variableDiffs);
      rec = stepJavaDebugForward(session);
    }
    expect(entered.length).toBeGreaterThan(5);
    expect(entered.every((v) => v.name === "n" && v.status === "unchanged")).toBe(true);
  });

  const MAIN_WITH_COUNTER = `public class Main {
  public static void main(String[] args) {
    Zaehler z = new Zaehler(1);
    int x = z.doppelt(4);
    System.out.println(x);
  }
}
`;
  const COUNTER = `public class Zaehler {
  private int stand = 5;
  private String name;

  public Zaehler(int start) {
    stand = stand + start;
  }

  public int doppelt(int wert) {
    stand++;
    return wert * 2;
  }
}
`;

  it("example 3: steps into a second file and back", () => {
    const session = start(MAIN_WITH_COUNTER, { "Zaehler.java": COUNTER });
    expect(runToEnd(session)).toEqual([
      "Main:3",
      "Zaehler:2", "Zaehler:6", "Zaehler:7",
      "Main:4",
      "Zaehler:10", "Zaehler:11",
      "Main:4<",
      "Main:5",
      "Main:6",
    ]);
    const inMethod = session.steps.find((s) => s.uri === "ws:///Zaehler.java" && s.line === 11)!;
    expect(inMethod.lineText).toBe("return wert * 2;");
    expect(inMethod.displayMethodName).toBe("Zaehler.doppelt");
    expect(session.steps.find((s) => s.returnedFrom !== null)!.returnedFrom).toBe("Zaehler.doppelt");
  });

  it("starts in main even if the debugged file is not the one with main", () => {
    const started = startJavaDebugSession({
      source: COUNTER,
      uri: "ws:///Zaehler.java",
      extraFiles: [{ uri: MAIN, source: MAIN_WITH_COUNTER }],
    });
    expect(format(started.session!.steps[0]!)).toBe("Main:3");
  });

  it("applies breakpoints only to their own file, forward and after going back", () => {
    const session = start(MAIN_WITH_COUNTER, { "Zaehler.java": COUNTER });
    // Main.java line 6 is `}`, Zaehler.java line 6 is a statement of the constructor.
    const inCounter = new Map([["ws:///Zaehler.java", new Set([6, 11])]]);
    expect(format(continueJavaDebugSession(session, { breakpoints: inCounter }))).toBe("Zaehler:6");
    expect(format(continueJavaDebugSession(session, { breakpoints: inCounter }))).toBe("Zaehler:11");
    expect(format(stepJavaDebugBack(session)!)).toBe("Zaehler:10");
    expect(format(stepJavaDebugBack(session)!)).toBe("Main:4");
    expect(format(continueJavaDebugSession(session, { breakpoints: inCounter }))).toBe("Zaehler:11");
    expect(continueJavaDebugSession(session, { breakpoints: inCounter }).halted).toBe(true);
    expect(session.steps.at(-1)!.stdout).toBe("8\n");
  });

  it("a breakpoint on a calling line is not hit again when the call returns", () => {
    const session = start(MAIN_WITH_COUNTER, { "Zaehler.java": COUNTER });
    const breakpoints = new Map([[MAIN, new Set([4])]]);
    expect(format(continueJavaDebugSession(session, { breakpoints }))).toBe("Main:4");
    expect(continueJavaDebugSession(session, { breakpoints }).halted).toBe(true);
  });

  it("a breakpoint inside a statement across several lines stops at that statement", () => {
    const session = start(`public class Main {
  public static void main(String[] args) {
    int a = 1;
    System.out.println(
        a
        + 2);
  }
}
`);
    const breakpoints = new Map([[MAIN, new Set([5])]]);
    expect(format(continueJavaDebugSession(session, { breakpoints }))).toBe("Main:4");
  });

  it("going back and forward again neither repeats output nor changes the recorded steps", () => {
    const session = start(`public class Main {
  public static void main(String[] args) {
    System.out.println("a");
    System.out.println("b");
    System.out.println("c");
  }
}
`);
    stepJavaDebugForward(session);
    const atThird = stepJavaDebugForward(session);
    stepJavaDebugBack(session);
    stepJavaDebugBack(session);
    stepJavaDebugForward(session);
    expect(stepJavaDebugForward(session)).toBe(atThird);
    expect(stepJavaDebugForward(session).stdout).toBe("a\nb\nc\n");
  });

  describe("loops: the condition appears on every pass and when the loop ends", () => {
    it.each([
      ["for", "for (int i = 0; i < 2; i++) {\n  int q = i * i;\n}", "3 4 3 4 3 6"],
      ["for without a pass", "for (int i = 0; i < 0; i++) {\n  int q = i;\n}", "3 6"],
      ["for on one line", "int s = 0;\nfor (int i = 0; i < 3; i++) s += i;", "3 4 4 4 4 5"],
      ["for with the header across lines", "for (int i = 0;\n  i < 2;\n  i++) {\n  int q = i;\n}", "3 4 6 5 4 6 5 4 8"],
      ["for with continue and break", "for (int i = 0; ; i++) {\n  if (i == 1) {\n    continue;\n  }\n  if (i == 2) {\n    break;\n  }\n}", "3 4 7 3 4 5 3 4 7 8 11"],
      ["while", "int i = 0;\nwhile (i < 2) {\n  i++;\n}", "3 4 5 4 5 4 7"],
      ["while on one line", "int i = 0;\nwhile (i < 3) i++;", "3 4 4 4 4 5"],
      ["while with continue on one line", "int i = 0;\nwhile (i < 3) { i++; if (i > 0) continue; i = 9; }", "3 4 4 4 4 5"],
      ["while and declaration on one line", "int i = 0; while (i < 2) i++;", "3 3 3 4"],
      ["while with continue", "int i = 0;\nwhile (i < 2) {\n  i++;\n  if (i == 1) {\n    continue;\n  }\n  i++;\n}", "3 4 5 6 7 4 5 6 9 4 11"],
      ["do", "int i = 0;\ndo {\n  i++;\n} while (i < 2);", "3 5 6 5 6 7"],
      ["do on one line", "int i = 0;\ndo i++; while (i < 3);", "3 4 4 4 5"],
      ["enhanced for", "int[] a = {4, 5};\nfor (int x : a) {\n  int y = x;\n}", "3 4 5 4 5 4 7"],
      ["enhanced for on one line", "int[] a = {4, 5}; int s = 0;\nfor (int x : a) s += x;", "3 4 4 4 5"],
      ["nested", "for (int i = 0; i < 2; i++) {\n  for (int j = 0; j < 1; j++) {\n    int k = j;\n  }\n}", "3 4 5 4 3 4 5 4 3 8"],
    ])("%s", (_name, body, lines) => {
      expect(linesOf(body)).toBe(lines);
    });
  });

  describe("branches and other statements", () => {
    it.each([
      ["several statements on one line", "int a = 1; int b = 2; a = b;\nb = 3;", "3 4 5"],
      ["if on one line", "int a = 1;\nif (a > 0) a = 2; else a = 3;\na = 4;", "3 4 5 6"],
      ["else if chain", "int a = 2;\nif (a == 1) {\n  a = 10;\n} else if (a == 2) {\n  a = 20;\n} else {\n  a = 30;\n}", "3 4 6 7 11"],
      ["if without a matching branch", "int a = 2;\nif (a == 1) {\n  a = 10;\n}\na = 5;", "3 4 7 8"],
      ["ternary on one line", "int a = 2;\nint b = a > 1 ? 10 : 20;", "3 4 5"],
      ["ternary across lines", "int a = 2;\nint b = a > 5\n  ? 10\n  : 20;\na = 1;", "3 4 6 7 8"],
      ["short circuit across lines", "int a = 2;\nif (a > 5\n  && a < 9) {\n  a = 1;\n}\nif (a > 1\n  && a < 9) {\n  a = 1;\n}", "3 4 8 9 10 12"],
      ["switch statement", "int a = 2;\nswitch (a) {\n  case 1 -> a = 10;\n  case 2 -> a = 20;\n  default -> a = 30;\n}", "3 4 6 9"],
      ["switch with fall through", "int a = 1;\nswitch (a) {\n  case 1:\n    a = 10;\n  case 2:\n    a = 20;\n    break;\n  default:\n    a = 30;\n}", "3 4 6 8 9 13"],
      ["switch expression", "int a = 2;\nint b = switch (a) {\n  case 1 -> 10;\n  case 2 -> {\n    int c = 4;\n    yield c;\n  }\n  default -> 30;\n};\nb = 1;", "3 4 7 8 12 13"],
      ["try and finally", "int a = 1;\ntry {\n  a = 2;\n} catch (Exception e) {\n  a = 3;\n} finally {\n  a = 4;\n}", "3 5 9 11"],
      ["string concatenation across lines", 'int a = 1;\nString s = "a"\n  + a\n  + "b";\na = 2;', "3 4 7 8"],
      ["array initializer and multi-dimensional array", "int[][] m = new int[3][4];\nint[] a = {\n  1,\n  2\n};\na[0] = m[2][3];", "3 4 8 9"],
      ["comments and blank lines", "// eins\nint a = 1;\n\n/* zwei\n   drei */\na = 2;", "4 8 9"],
    ])("%s", (_name, body, lines) => {
      expect(linesOf(body)).toBe(lines);
    });
  });

  it("two calls on one line each enter the method", () => {
    expect(
      linesOf("int s = f(1) + f(2);\nleer();", "static int f(int x) {\nreturn x;\n}\nstatic void leer() {\n}\n"),
    ).toBe("3 7 3< 7 3< 4 10 5");
  });

  it("steps through toString() called by a string concatenation", () => {
    expect(
      linesOf('Main m = new Main();\nString s = "x" + m;', "public String toString() {\nreturn \"M\";\n}\n"),
    ).toBe("3 4 7 4< 5");
  });

  it("constructors: super call, field initializers, then the body", () => {
    const session = start(
      `public class Main {
  public static void main(String[] args) {
    Hund h = new Hund("Bello");
    Punkt p = new Punkt(1, 2);
    int x = p.x();
    Tier t = new Tier();
  }
}
`,
      {
        "Tier.java": "public class Tier {\n  int alter = 3;\n}\n",
        "Hund.java":
          "public class Hund extends Tier {\n  int pfoten = 4;\n  String name;\n  Hund(String n) {\n    super();\n    name = n;\n  }\n}\n",
        "Punkt.java": "public record Punkt(int x, int y) {\n  public Punkt {\n    int summe = x + y;\n  }\n}\n",
      },
    );
    expect(runToEnd(session)).toEqual([
      "Main:3",
      "Hund:5", "Tier:2", "Hund:2", "Hund:6", "Hund:7",
      "Main:4",
      "Punkt:3", "Punkt:4",
      "Main:5",
      "Main:6",
      "Tier:2",
      "Main:7",
    ]);
  });

  it("virtual calls enter the overriding method", () => {
    const session = start(
      "public class Main {\n  public static void main(String[] args) {\n    Tier t = new Hund();\n    String s = t.laut();\n  }\n}\n",
      {
        "Tier.java": "public class Tier {\n  String laut() {\n    return \"?\";\n  }\n}\n",
        "Hund.java": "public class Hund extends Tier {\n  String laut() {\n    return \"Wau\";\n  }\n}\n",
      },
    );
    expect(runToEnd(session)).toEqual(["Main:3", "Main:4", "Hund:3", "Main:4<", "Main:5"]);
  });

  it("skips the standard library but follows it back into the learner's code", () => {
    expect(
      linesOf('Queue<String> q = new Queue<>();\nq.enqueue("a");\nString s = q.front();\nq.dequeue();'),
    ).toBe("3 4 5 6 7");
  });

  it("static initial values are set before the first step, which is in main", () => {
    const session = start(
      `public class Main {
  static int start = 7;
  static Zaehler z = new Zaehler(start);
  public static void main(String[] args) {
    int a = start;
  }
}
`,
      { "Zaehler.java": COUNTER },
    );
    expect(format(session.steps[0]!)).toBe("Main:5");
  });

  it("works for a file without a class", () => {
    const session = start("int summe = 1;\n\nvoid main() {\n  summe = plus(summe);\n}\n\nint plus(int a) {\n  return a + 1;\n}\n");
    expect(runToEnd(session)).toEqual(["Main:4", "Main:8", "Main:4<", "Main:5"]);
    expect(session.steps[1]!.displayMethodName).toBe("plus");
  });

  it("shows a variable only once it has a value and only inside its block", () => {
    const session = start(`public class Main {
  public static void main(String[] args) {
    for (int i = 0; i < 1; i++) {
      int q = 8;
      q = 9;
    }
    int spaeter = 5;
    spaeter = 6;
  }
}
`);
    const byLine: string[] = [];
    let rec = session.steps[0]!;
    while (!rec.halted) {
      byLine.push(`${rec.line} ${JSON.stringify(variables(rec))}`);
      rec = stepJavaDebugForward(session);
    }
    expect(byLine).toEqual([
      "3 {}",
      '4 {"i":"0"}',
      '5 {"i":"0","q":"8"}',
      '3 {"i":"0"}',
      "7 {}",
      '8 {"spaeter":"5"}',
      '9 {"spaeter":"6"}',
    ]);
  });

  describe("runtime errors", () => {
    function failure(source: string, extra: Record<string, string> = {}): DebugStepRecord {
      const rec = continueJavaDebugSession(start(source, extra));
      expect(rec.trap).not.toBeNull();
      return rec;
    }

    it("names file, line and variables of the failing statement", () => {
      const rec = failure(
        "public class Main {\n  public static void main(String[] args) {\n    new Feld().lies(4);\n  }\n}\n",
        {
          "Feld.java":
            "public class Feld {\n  int[] werte = new int[3];\n  int lies(int i) {\n    int x = 1;\n    if (x == 1) {\n      x = werte[i];\n    }\n    return x;\n  }\n}\n",
        },
      );
      expect(format(rec)).toBe("Feld:6");
      expect(variables(rec)).toMatchObject({ i: "4", x: "1" });
      expect(rec.pointerIncidents.find((p) => p.kind === "ARRAY_OOB")).toMatchObject({
        line: 6,
        uri: "ws:///Feld.java",
      });
    });

    it("points to the failing line within a statement across several lines", () => {
      const rec = failure(
        "public class Main {\n  public static void main(String[] args) {\n    int n = 0;\n    int x = 5\n      + 7\n      / n;\n  }\n}\n",
      );
      expect(format(rec)).toBe("Main:6");
    });

    it("points to the calling line if the standard library reports the error", () => {
      const rec = failure(
        "public class Main {\n  public static void main(String[] args) {\n    ArrayList<Integer> l = new ArrayList<>();\n    int a = 1;\n    int x = l.get(a);\n  }\n}\n",
      );
      expect(format(rec)).toBe("Main:5");
      expect(variables(rec)).toMatchObject({ a: "1" });
    });

    it("points to a failing static initial value", () => {
      const rec = failure(
        "public class Main {\n  static int n = 0;\n  static int x = 1 / n;\n  public static void main(String[] args) {\n  }\n}\n",
      );
      expect(format(rec)).toBe("Main:3");
    });
  });

  it("a pointer incident names the line that caused it and keeps it", () => {
    const session = start(
      `public class Main {
  public static void main(String[] args) {
    Knoten a = new Knoten();
    Knoten b = new Knoten();
    a.next = b;
    b.next = a;
    int x = 1;
    int y = 2;
  }
}
`,
      { "Knoten.java": "public class Knoten {\n  Knoten next;\n}\n" },
    );
    runToEnd(session);
    const cycleLines = session.steps.flatMap((s) =>
      s.pointerIncidents.filter((p) => p.kind === "CYCLE_DETECTED").map((p) => `${s.line}:${p.line}`),
    );
    expect(cycleLines).toEqual(["7:6", "8:6", "9:6"]);
  });

  it("keeps stepping back and forth usable in very long runs", () => {
    const session = start(
      "public class Main {\n  public static void main(String[] args) {\n    int s = 0;\n    for (int i = 0; i < 3000; i++) {\n      s += i;\n    }\n    s = 1;\n  }\n}\n",
    );
    const breakpoints = new Map([[MAIN, new Set([7])]]);
    let rec = continueJavaDebugSession(session, { breakpoints });
    for (let i = 0; i < 5 && rec.line !== 7; i += 1) {
      rec = continueJavaDebugSession(session, { breakpoints });
    }
    expect(format(rec)).toBe("Main:7");
    expect(rec.sourceStepIndex).toBe(6003);
    expect(format(stepJavaDebugBack(session)!)).toBe("Main:4");
    expect(stepJavaDebugForward(session)).toBe(rec);
  });
});

describe("around the debugger", () => {
  it("names the learner's line for a runtime error in a normal run, also inside the library", () => {
    const res = executeJavaRequest({
      version: WORKER_PROTOCOL_VERSION,
      requestId: 1,
      kind: "java:run",
      source:
        'public class Main {\n  public static void main(String[] args) {\n    Helfer.lies("abc");\n  }\n}\n',
      uri: MAIN,
      compilationMode: "standard",
      extraFiles: [
        {
          uri: "ws:///Helfer.java",
          source:
            "public class Helfer {\n  static int lies(String s) {\n    int x = 1;\n    return x + Integer.parseInt(s);\n  }\n}\n",
        },
      ],
    });
    expect(res).toMatchObject({
      result: { exitStatus: "trap", trapLocation: { uri: "ws:///Helfer.java", line: 4 } },
    });
  });

  it("keeps breakpoints with their file when it is renamed or deleted", () => {
    const all = new Map([
      [MAIN, new Set([3])],
      ["ws:///A.java", new Set([1, 2])],
    ]);
    expect(moveJavaBreakpoints(all, "ws:///A.java", "ws:///B.java")).toEqual(
      new Map([
        [MAIN, new Set([3])],
        ["ws:///B.java", new Set([1, 2])],
      ]),
    );
    expect(moveJavaBreakpoints(all, "ws:///A.java", null)).toEqual(new Map([[MAIN, new Set([3])]]));
    expect(moveJavaBreakpoints(all, "ws:///C.java", null)).toBe(all);
  });
});
