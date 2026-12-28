import type { CompilationUnitMode } from "@oide/java-engine/contracts";
import { describe, expect, it } from "vitest";
import {
  continueJavaDebugSession,
  formatHeapValueDe,
  getJavaDebugStagePackets,
  getJavaDebugStderr,
  getJavaDebugStdout,
  isJavaDebugSessionCurrent,
  resolveJavaBreakpoints,
  startJavaDebugSession,
  stepJavaDebugBack,
  stepJavaDebugForward,
  type DebugStepRecord,
  type JavaDebugSession,
} from "./java-debugger.js";
import { computeHeapLayout } from "./heap-layout.js";
import { moveJavaBreakpoints } from "./JavaWorkspaceView.js";
import { executeJavaRequest } from "../workers/java-exec.worker.js";
import { WORKER_PROTOCOL_VERSION } from "../workers/protocol.js";

const MAIN = "ws:///Main.java";

function start(
  source: string,
  extraFiles: Readonly<Record<string, string>> = {},
  compilationMode?: CompilationUnitMode,
): JavaDebugSession {
  const started = startJavaDebugSession({
    source,
    ...(compilationMode !== undefined ? { compilationMode } : {}),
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

/** How often continuing the program stops at a breakpoint on each of the lines. */
function hitsPerLine(source: string, lines: readonly number[]): Record<string, number> {
  const hitsAt = (line: number): number => {
    const session = start(source);
    const breakpoints = new Map([[MAIN, new Set([line])]]);
    let hits = 0;
    while (!continueJavaDebugSession(session, { breakpoints }).step.halted) hits += 1;
    return hits;
  };
  return Object.fromEntries(lines.map((line) => [line, hitsAt(line)]));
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
    expect(getJavaDebugStdout(session, rec)).toBe("2\n");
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
    expect(format(continueJavaDebugSession(session, { breakpoints: inCounter }).step)).toBe("Zaehler:6");
    expect(format(continueJavaDebugSession(session, { breakpoints: inCounter }).step)).toBe("Zaehler:11");
    expect(format(stepJavaDebugBack(session)!)).toBe("Zaehler:10");
    expect(format(stepJavaDebugBack(session)!)).toBe("Main:4");
    expect(format(continueJavaDebugSession(session, { breakpoints: inCounter }).step)).toBe("Zaehler:11");
    expect(continueJavaDebugSession(session, { breakpoints: inCounter }).step.halted).toBe(true);
    expect(getJavaDebugStdout(session, session.steps.at(-1)!)).toBe("8\n");
  });

  it("a breakpoint on a calling line is not hit again when the call returns", () => {
    const session = start(MAIN_WITH_COUNTER, { "Zaehler.java": COUNTER });
    const breakpoints = new Map([[MAIN, new Set([4])]]);
    expect(format(continueJavaDebugSession(session, { breakpoints }).step)).toBe("Main:4");
    expect(continueJavaDebugSession(session, { breakpoints }).step.halted).toBe(true);
  });

  it("a breakpoint inside a statement across several lines stops when that line is reached", () => {
    const session = start(`public class Main {
  public static void main(String[] args) {
    int a = 1;
    System.out.println(
        a
        + 2);
  }
}
`);
    const breakpoints = new Map([[MAIN, new Set([5, 6])]]);
    expect(format(continueJavaDebugSession(session, { breakpoints }).step)).toBe("Main:5");
    expect(format(continueJavaDebugSession(session, { breakpoints }).step)).toBe("Main:6");
    expect(continueJavaDebugSession(session, { breakpoints }).step.halted).toBe(true);

    // The lines were passed without a stop the first time: going back, their statement stops.
    const later = start(session.sources.get(MAIN)!.join("\n"));
    runToEnd(later);
    while (later.currentIndex > 0) stepJavaDebugBack(later);
    expect(format(continueJavaDebugSession(later, { breakpoints }).step)).toBe("Main:4");
    expect(continueJavaDebugSession(later, { breakpoints }).step.halted).toBe(true);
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
    expect(getJavaDebugStdout(session, stepJavaDebugForward(session))).toBe("a\nb\nc\n");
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
      ["while with a variable on its own line", "boolean b = true;\nint n = 0;\nwhile (\nb\n) {\nn++;\nb = n < 2;\n}", "3 4 5 8 9 5 8 9 5 11"],
      ["for with a variable on its own line", "boolean b = true;\nfor (; (\nb\n); ) {\nb = false;\n}", "3 4 7 4 9"],
      ["for with an update across lines", "for (int i = 0; i < 2; i =\ni + 1) {\n}", "3 3 3 6"],
      ["do with a loop at its start", "int n = 0;\ndo { for (int i = 0; i < 1; i++) { n++; }\n} while (n < 2);", "3 4 4 5 4 4 5 6"],
      ["while without a body, condition across lines", "int i = 0;\nwhile (i++\n< 2);", "3 4 4 4 6"],
      ["while without a body, one pass", "int i = 0;\nwhile (i++\n< 1);", "3 4 4 6"],
      ["while with empty braces, condition on its own line", "int i = 0;\nwhile (\ni++ < 2\n) {}", "3 4 4 4 7"],
      ["for without update and body", "int i = 0;\nfor (; i++\n< 2; ) {}", "3 4 4 4 6"],
      ["for without condition, body across lines", "int i = 0;\nfor (;;) { if (i++\n> 1) break; }", "3 4 4 4 5 6"],
      ["for with an update after a condition across lines", "for (int i = 0; i\n< 2; i++) {}", "3 4 3 4 3 5"],
      ["while in while, body across lines", "int i = 0;\nwhile (i++ < 2) while (i++ < 2) i = i\n+ 0;", "3 4 4 6"],
      // Compared with the Java debugger: it also stops once per pass at the head.
      ["for with an update across lines and a body", "for (int i = 0; i < 2; i =\ni + 1) {\nint y = i;\n}", "3 5 3 5 3 7"],
      ["for with two updates on two lines", "int s = 0;\nfor (int i = 0; i < 2; i++,\ns++) {\nint y = i;\n}", "3 4 6 4 6 4 8"],
      ["for with an update that starts on the line of the condition", "for (int i = 0;\ni < 2; i =\ni + 1) {\nint y = i;\n}", "3 4 6 4 6 4 8"],
      ["for with an update on its own line", "for (int i = 0;\ni < 2;\ni++) {\nint y = i;\n}", "3 4 6 5 4 6 5 4 8"],
      ["for without a head and one pass", "int i = 0;\nfor (;;) {\ni++;\nif (i == 1) break;\n}\ni = 9;", "3 5 6 8 9"],
      ["for without a head and three passes", "int i = 0;\nfor (;;) {\ni++;\nif (i == 3) break;\n}\ni = 9;", "3 5 6 5 6 5 6 8 9"],
      ["for with nothing but an initial value", "int i = 0;\nfor (i = 1;;) {\ni++;\nif (i == 3) break;\n}\ni = 9;", "3 4 5 6 5 6 8 9"],
      ["for each over an array on its own line", "int[] a = {1, 2};\nfor (int x :\na) {\nint y = x;\n}", "3 4 6 4 6 4 8"],
      ["for each over an empty array on its own line", "int[] a = {};\nfor (int x :\na) {\nint y = x;\n}", "3 4 8"],
      ["for each over a list on its own line", "java.util.ArrayList<Integer> a = new java.util.ArrayList<>(); a.add(1); a.add(2);\nfor (int x :\na) {\nint y = x;\n}", "3 4 6 4 6 4 8"],
      ["for each over a list without a body", "java.util.ArrayList<Integer> a = new java.util.ArrayList<>(); a.add(1); a.add(2);\nfor (int x : a);\nfor (int x :\na);", "3 4 4 4 5 5 5 7"],
      ["for each without a body", "int[] a = {1, 2};\nfor (int x : a);\nfor (int x :\na);", "3 4 4 4 5 5 5 7"],
      ["do and while on one line", "int n = 0;\ndo while (n % 2 == 0) n++; while (n++ < 2);", "3 4 4 4 4 5"],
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
      ["try and finally", "int a = 1;\ntry {\n  a = 2;\n} catch (Exception e) {\n  a = 3;\n} finally {\n  a = 4;\n}", "3 5 9 10 11"],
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

  describe("a call at the end of a loop on one line is followed by the next pass, not by a return", () => {
    // C stands for a step inside `call` or `f`. The Java debugger stops equally often.
    const members = "\n".repeat(20) + "static void call() {\n}\nstatic int f() {\nreturn 1;\n}\n";
    it.each([
      ["while", "int i = 0;\nwhile (i++ < 2) call();\ni = 9;", "3 4 C 4 C 4 5 6"],
      ["while with braces", "int i = 0;\nwhile (i++ < 2) { call(); }\ni = 9;", "3 4 C 4 C 4 5 6"],
      ["unused result", "int i = 0;\nwhile (i++ < 2) f();\ni = 9;", "3 4 C 4 C 4 5 6"],
      ["for without update", "int i = 0;\nfor (; i++ < 2; ) call();\ni = 9;", "3 4 C 4 C 4 5 6"],
      ["for with update", "for (int i = 0; i < 2; i++) call();\nint j = 9;", "3 C 3 C 3 4 5"],
      ["for without condition", "int i = 0;\nfor (;;) { if (i++ > 1) break; call(); }\ni = 9;", "3 4 C 4 C 4 5 6"],
      ["condition with a call, which does go on", "int i = 0;\nwhile (i++ < 2 * f()) call();\ni = 9;", "3 4 C 4< C 4 C 4< C 4 C 4< 5 6"],
    ])("%s", (_name, body, lines) => {
      expect(linesOf(body, members).replace(/\b[23]\d\b/g, "C")).toBe(lines);
    });
  });

  describe("a call at the end of a branch does not stop again when it returns", () => {
    // R, F and K stand for a step inside `leer`, `f` and the constructor of `K`.
    const members = "\n".repeat(20) + "static int a;\nstatic int f() {\nreturn 1;\n}\nstatic void leer() {\n}\n";
    it.each([
      ["if with else", "if (a == 0) {\n  leer();\n} else {\n  a = 9;\n}\na = 1;", "3 4 R 8 9"],
      ["if with else, without braces", "if (a == 0)\n  leer();\nelse\n  a = 9;\na = 1;", "3 4 R 7 8"],
      ["nested if with else", "if (a == 0) {\n  if (a == 0) {\n    leer();\n  } else {\n    a = 9;\n  }\n} else {\n  a = 9;\n}\na = 1;", "3 4 5 R 12 13"],
      ["last statement of a method", "if (a == 0) {\n  leer();\n} else {\n  a = 9;\n}", "3 4 R 8"],
      ["constructor", "if (a == 0) {\n  new K();\n} else {\n  a = 9;\n}\na = 1;", "3 4 K 8 9"],
      ["constructor with a variable", "if (a == 0) {\n  K k = new K();\n} else {\n  a = 9;\n}\na = 1;", "3 4 K 8 9"],
      ["switch with arrows", "switch (a) {\n  case 0 -> leer();\n  default -> a = 9;\n}\na = 1;", "3 4 R 7 8"],
      ["switch with arrow and block", "switch (a) {\n  case 0 -> {\n    leer();\n  }\n  default -> a = 9;\n}\na = 1;", "3 5 R 9 10"],
      ["body of a loop", "for (int i = 0; i < 2; i++) {\n  if (i < 5) {\n    leer();\n  } else {\n    a = 9;\n  }\n}", "3 4 5 R 3 4 5 R 3 10"],
      ["body of while", "while (a < 2) {\n  a++;\n  leer();\n}", "3 4 5 R 3 4 5 R 3 7"],
      ["body of do", "do {\n  a++;\n  leer();\n} while (a < 2);", "4 5 R 6 4 5 R 6 7"],
      ["enhanced for", "for (int x : new int[2]) {\n  leer();\n}", "3 4 R 3 4 R 3 6"],
      ["update of a loop", "for (int i = 0; i < 2; leer()) {\n  i++;\n}", "3 4 3 R 3< 4 3 R 3< 6"],
      ["try and finally", "try {\n  leer();\n} finally {\n  leer();\n}\na = 1;", "4 R 6 R 7 8 9"],
      ["unused result", "f();\na = 1;", "3 F 4 5"],
      ["unused result in if with else", "if (a == 0) {\n  f();\n} else {\n  a = 9;\n}\na = 1;", "3 4 F 8 9"],
      ["unused result in a switch with arrows", "switch (a) {\n  case 0 -> f();\n  default -> a = 9;\n}\na = 1;", "3 4 F 7 8"],
      ["unused results in the head of a loop", "for (f();\n    a < 2;\n    f())\n  a++;", "3 F 4 6 5 F 4 6 5 F 4 7"],
      ["unused result, one more statement on the line", "f(); a = 1;\na = 2;", "3 F 3< 4 5"],
      ["one more statement on the line", "leer(); a = 1;\na = 2;", "3 R 3< 4 5"],
      ["work left in a declaration", "int x = f();\na = 1;", "3 F 3< 4 5"],
      ["work left in ?:", "a = a == 0 ? f() : 9;\na = 1;", "3 F 3< 4 5"],
      ["work left in a switch expression", "a = switch (a) {\n  case 0 -> f();\n  default -> 9;\n};\na = 1;", "3 4 F 4< 7 8"],
      ["work left in a condition", "if (f() == 1) {\n  a = 2;\n}", "3 F 3< 4 6"],
    ])("%s", (_name, body, expected) => {
      const source = `public class Main {\n  public static void main(String[] args) {\n${body}\n  }\n${members}static class K {\nK() {\n}\n}\n}\n`;
      const lines = source.split("\n");
      const lineOf = (text: string, offset: number): string => String(lines.indexOf(text) + 1 + offset);
      const session = start(source);
      const steps = runToEnd(session).map((step) => step.replace("Main:", ""));
      const names: Record<string, string> = {
        [lineOf("static void leer() {", 1)]: "R",
        [lineOf("static int f() {", 1)]: "F",
        [lineOf("K() {", 1)]: "K",
      };
      expect(steps.map((step) => names[step] ?? step).join(" ")).toBe(expected);
    });
  });

  it("does not stop again after toString(), equals() and hashCode() with an unused result", () => {
    expect(
      linesOf(
        "Object o = new Main();\no.toString();\no.equals(o);\no.hashCode();\nint a = 1;",
        'public String toString() {\nreturn "M";\n}\npublic boolean equals(Object p) {\nreturn true;\n}\npublic int hashCode() {\nreturn 1;\n}\n',
      ),
    ).toBe("3 4 10 5 13 6 16 7 8");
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

  it("stops once at an attribute with a constant value", () => {
    const session = start(
      "public class Main {\n  public static void main(String[] args) {\n    new Hund();\n  }\n}\n",
      { "Hund.java": "public class Hund extends Tier {\n  final int pfoten = 4;\n}\n", "Tier.java": "public class Tier {\n  int alter = 3;\n}\n" },
    );
    expect(runToEnd(session)).toEqual(["Main:3", "Tier:2", "Hund:2", "Main:4"]);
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
      const rec = continueJavaDebugSession(start(source, extra)).step;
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
    let rec = continueJavaDebugSession(session, { breakpoints }).step;
    for (let i = 0; i < 5 && rec.line !== 7; i += 1) {
      rec = continueJavaDebugSession(session, { breakpoints }).step;
    }
    expect(format(rec)).toBe("Main:7");
    expect(rec.sourceStepIndex).toBe(6003);
    expect(format(stepJavaDebugBack(session)!)).toBe("Main:4");
    expect(stepJavaDebugForward(session)).toBe(rec);
  });
});

describe("breakpoints on lines without a statement", () => {
  const source = `public class Main {
  static final int GRENZE = 3;

  static int f(int n) {
    // Kommentar
    if (n > GRENZE) {
      n = 1;
    } else {
      n = 2;
    }
    return n
      + 1;
  }

  public static void main(String[] args) {
    f(9);
    f(1);
  }
}
// Ende
`;
  const at = (...lines: number[]) => new Map([[MAIN, new Set(lines)]]);

  it("take effect on the next line of the file that can stop", () => {
    const session = start(source);
    const moved = (line: number) => [
      ...resolveJavaBreakpoints(session, at(line)).breakpoints.get(MAIN)!,
    ];
    expect([2, 3, 4, 5, 8, 10, 12, 13].map((line) => moved(line)[0])).toEqual([
      6, 6, 6, 6, 9, 11, 12, 16,
    ]);
    expect(moved(7)).toEqual([7]);
    expect([...resolveJavaBreakpoints(session, at(5, 6)).breakpoints.get(MAIN)!]).toEqual([6]);
    expect(format(continueJavaDebugSession(session, { breakpoints: at(8) }).step)).toBe("Main:9");
  });

  it("on static fields and enum constants move to the next statement of their own file", () => {
    const session = start(
      `public class Main {
  static int a = 1;
  static int b = a > 0 ? 2 : 3;
  static boolean c = a > 0
    && b > 0;
  static int d = switch (a) {
    case 1 -> 5;
    default -> 6;
  };
  public static void main(String[] args) {
    a = Farbe.ROT.wert + Andere.z;
  }
  static int e = a > 0 ? 2 : 3;
}
`,
      {
        "Farbe.java":
          "public enum Farbe {\n  ROT(1 > 0 ? 1 : 2),\n  BLAU(3);\n  final int wert;\n  Farbe(int w) {\n    wert = w;\n  }\n}\n",
        "Andere.java": `public class Andere {${"\n".repeat(20)}static int z = 1 > 0 ? 1 : 2;\n}\n`,
      },
    );
    const resolve = (uri: string, line: number) => {
      const { breakpoints, unreachable } = resolveJavaBreakpoints(session, new Map([[uri, new Set([line])]]));
      return unreachable.length > 0 ? null : [...breakpoints.get(uri)!][0];
    };
    expect([1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((line) => resolve(MAIN, line))).toEqual(
      Array.from({ length: 10 }, () => 11),
    );
    expect(resolve(MAIN, 13)).toBeNull();
    expect([1, 2, 3, 4].map((line) => resolve("ws:///Farbe.java", line))).toEqual([6, 6, 6, 6]);
    expect([2, 21].map((line) => resolve("ws:///Andere.java", line))).toEqual([null, null]);
  });

  it("are hit in code that runs before main, which otherwise is skipped", () => {
    const source = `public class Main {
  enum Farbe {
    ROT(1), BLAU(2);
    final int wert;
    Farbe(int w) {
      wert = w;
    }
  }
  static int start = berechne(Farbe.ROT.wert + 3);
  static int berechne(int n) {
    return n * 2;
  }
  public static void main(String[] args) {
    int x = start;
  }
}
`;
    const stops = (...lines: number[]): string[] => {
      const breakpoints = at(...lines);
      const { session } = startJavaDebugSession({ source, uri: MAIN, breakpoints });
      const out: string[] = [];
      for (let rec = session!.steps[0]!; !rec.halted; ) {
        out.push(format(rec));
        rec = continueJavaDebugSession(session!, { breakpoints }).step;
      }
      return out;
    };
    expect(stops()).toEqual(["Main:14"]);
    expect(stops(6)).toEqual(["Main:6", "Main:6"]);
    expect(stops(2, 11, 14)).toEqual(["Main:6", "Main:6", "Main:11", "Main:14"]);
    expect(stops(9)).toEqual(["Main:11"]);

    const { session } = startJavaDebugSession({ source, uri: MAIN, breakpoints: at(11) });
    expect(runToEnd(session!)).toEqual(["Main:11", "Main:14", "Main:15"]);
  });

  describe("in the first statement of main do not change where the program starts", () => {
    it.each([
      ["a call on its own line", "int x =\nf() + 1;"],
      ["a call behind the first operand", "int x = 1\n+ f();"],
      ["a condition on its own line", "if (\nf() > 5) { }"],
      ["a loop as the only statement", "while (\nf() > 5);"],
      ["a call as the only argument", "System.out.println(\nf());"],
    ])("%s", (_name, body) => {
      const source = `public class Main {\n  public static void main(String[] args) {\n${body}\n  }\n  static int f() {\n    return 1;\n  }\n}\n`;
      for (const breakpoints of [at(4), at(3, 4)]) {
        const session = startJavaDebugSession({ source, uri: MAIN, breakpoints }).session!;
        expect(format(session.steps[0]!)).toBe("Main:3");
        expect(session.steps[0]!.enteredLines.map((l) => l.line)).toEqual([3]);
        expect(format(continueJavaDebugSession(session, { breakpoints }).step)).toBe("Main:4");
        expect(continueJavaDebugSession(session, { breakpoints }).step.halted).toBe(true);
      }
    });

    it("but code before main still stops first", () => {
      const source = `public class Main {\n  static int a =\n    f();\n  public static void main(String[] args) {\n    a =\n      f();\n  }\n  static int f() {\n    return 1;\n  }\n}\n`;
      const breakpoints = at(6, 9);
      const session = startJavaDebugSession({ source, uri: MAIN, breakpoints }).session!;
      const stops = [format(session.steps[0]!)];
      for (let i = 0; i < 2; i += 1) stops.push(format(continueJavaDebugSession(session, { breakpoints }).step));
      expect(stops).toEqual(["Main:9", "Main:6", "Main:9"]);
      expect(continueJavaDebugSession(session, { breakpoints }).step.halted).toBe(true);
    });
  });

  it.each([
    ["an empty array", "int[] a = {};", ["4", "end"]],
    ["two elements", "int[] a = {10, 20};", ["4", "4", "4", "end"]],
    ["an empty list", "java.util.ArrayList<Integer> a = new java.util.ArrayList<>();", ["4", "end"]],
    ["a list", "java.util.ArrayList<Integer> a = new java.util.ArrayList<>(); a.add(10); a.add(20);", ["4", "4", "4", "end"]],
  ])("on the head of a for each over lines are hit once per pass: %s", (_name, declaration, hits) => {
    const session = start(`public class Main {\n  public static void main(String[] args) {\n${declaration}\nfor (int x :\na) {\nint y = x;\n}\n  }\n}\n`);
    const stops: string[] = [];
    while (stops.at(-1) !== "end") {
      const { step } = continueJavaDebugSession(session, { breakpoints: at(4) });
      stops.push(step.halted ? "end" : String(step.line));
    }
    expect(stops).toEqual(hits);
  });

  it.each([
    ["one update", "int s = 0;\nfor (int i = 0; i < 2; i =\ni + 1) {\ns++;\n}", 4, ["4", "4", "4"]],
    ["two updates", "int s = 0;\nfor (int i = 0; i < 2; i++,\ns++) {\nint y = i;\n}", 4, ["4", "4", "4"]],
    ["condition and update below the head", "for (int i = 0;\ni < 2; i =\ni + 1) {\nint y = i;\n}", 4, ["4", "4", "4"]],
    ["the second line of the update", "int s = 0;\nfor (int i = 0; i < 2; i =\ni + 1) {\ns++;\n}", 5, ["5", "5"]],
    // Like in Java, the line of `for (;;)` has no code of its own.
    ["for without a head", "int i = 0;\nfor (;;) {\ni++;\nif (i == 1) break;\n}", 4, ["5"]],
    ["for without a head, two passes", "int i = 0;\nfor (;;) {\ni++;\nif (i == 2) break;\n}", 4, ["5", "5"]],
  ])("in a loop over lines are hit once per pass: %s", (_name, body, line, hits) => {
    const session = start(`public class Main {\n  public static void main(String[] args) {\n${body}\n  }\n}\n`);
    const stops: string[] = [];
    for (;;) {
      const { step } = continueJavaDebugSession(session, { breakpoints: at(line) });
      if (step.halted) break;
      stops.push(String(step.line));
    }
    expect(stops).toEqual(hits);
  });

  it("on a case label move into that case instead of to the switch", () => {
    const session = start(`public class Main {
  public static void main(String[] args) {
    int a = 1;
    switch (a) {
      case -1 + 1:
        a = 5;
        break;
      case 2:
        a = 6;
    }
    a = switch (a) {
      case 1 -> {
        yield 3;
      }
      default -> 4;
    };
  }
}
`);
    const resolved = [5, 8, 12, 15].map(
      (line) => [...resolveJavaBreakpoints(session, at(line)).breakpoints.get(MAIN)!][0],
    );
    expect(resolved).toEqual([6, 9, 13, 15]);
  });

  it.each([
    ["?:", "switch (x) {\ncase (A > 0 ? 1 : 2):\nx = 10;\nbreak;\ndefault:\nx = 30;\n}\nx = 0;", "3 4 9 11 12"],
    ["&& and ||", "switch (x) {\ncase (A > 0 && A < 5 || A > 9 ? 3 : 4):\nx = 20;\ndefault:\nx = 30;\n}\nx = 0;", "3 4 8 10 11"],
    ["?: across lines", "switch (x) {\ncase (A > 0\n? 1\n: 2):\nx = 10;\nbreak;\ndefault:\nx = 30;\n}\nx = 0;", "3 4 11 13 14"],
    ["an arrow", "switch (x) {\ncase (A > 0 ? 1 : 2) -> x = 10;\ndefault -> x = 30;\n}\nx = 0;", "3 4 6 8 9"],
    ["a switch expression", "x = switch (x) {\ncase (A > 0 ? 1 : 2) -> 10;\ndefault -> 30;\n};\nx = 0;", "3 4 6 8 9"],
  ])("on a case label that does not match are not hit, label with %s", (_name, body, visited) => {
    const source = `public class Main {\n  public static void main(String[] args) {\nint x = 99;\n${body}\n  }\n  static final int A = 1;\n}\n`;
    expect(runToEnd(start(source)).join(" ").replaceAll("Main:", "")).toBe(visited);
    const atLabel = continueJavaDebugSession(start(source), { breakpoints: at(5) }).step;
    expect(atLabel.halted).toBe(true);
  });

  /** A breakpoint on a line marked `// <hits>` stays there and is hit that often. */
  function expectMarkedLines(body: string): void {
    const code = body.includes("return") ? body : `${body}\nreturn 0;`;
    expectMarkedSource(`public class Main {
  static String text() { return ""; }
  static void nimm(boolean x, int y) { } static int one() { return 1; } static int g(boolean x) { return 1; }
  static int f(int a, int b) {
${code}
  }
  public static void main(String[] args) {
    f(0, 1);
    f(1, 1);
  }
}
`);
  }

  function expectMarkedSource(source: string): void {
    const wanted: number[][] = [];
    const found: number[][] = [];
    source.split("\n").forEach((text, i) => {
      const mark = / \/\/ (\d+)$/.exec(text);
      if (mark === null) return;
      wanted.push([i + 1, i + 1, Number(mark[1])]);
      const session = start(source);
      const moved = [...resolveJavaBreakpoints(session, at(i + 1)).breakpoints.get(MAIN)!];
      let hits = 0;
      while (!continueJavaDebugSession(session, { breakpoints: at(i + 1) }).step.halted) hits += 1;
      found.push([i + 1, moved[0]!, hits]);
    });
    expect(found).toEqual(wanted);
  }

  it.each([
    ["?:", "int x = (a > 0\n? 10\n: 20)\n+ b; // 2"],
    ["?: across more lines", "int x = (a > 0\n? 10\n+ a // 1\n: 20\n+ a) // 1\n+ b; // 2"],
    ["nested ?:", "int x = (a > 0\n? a > 5\n? 1\n: 2\n: 3)\n+ b; // 2"],
    ["?: as the left side of ?:", "int x = (a > 0\n? 10\n: 20)\n+ b // 2\n> 5\n? 1\n: 2;"],
    ["&&", "String t = (a > 0\n&& b > 0)\n+ text(); // 2"],
    ["||", "String t = (a > 0\n|| b > 0)\n+ text(); // 2"],
    ["&& as an argument", "nimm(a > 0\n&& b > 0,\nb); // 2"],
    ["&& in a condition", "if ((a > 0\n&& b > 0)\n== true) // 2\nb++;"],
    ["a switch expression", "int x = switch (a) {\ncase 1 -> 10;\ndefault -> 20;\n}\n+ b; // 2"],
    ["a switch expression with blocks", "int x = switch (a) {\ncase 1 -> 10;\ndefault -> {\nb++;\nyield b\n+ 1; // 1\n}\n}\n+ b; // 2"],
    ["?: in a return", "return (a > 0\n? 10\n: 20)\n+ b; // 2"],
    // The condition and its branches share a line with code that always runs.
    ["&& on one line in an argument", "int x = 1\n+ g(a > 0 && b > 0); // 2"],
    ["&& on one line as the argument", "nimm(\na > 0 && b > 0, // 2\nb); // 2"],
    ["|| on one line", "String t = \"x=\"\n+ (a > 0 || b > 0); // 2"],
    ["?: on one line after a call", "int x = 1\n+ (one() > 0 ? 10 : 20); // 2"],
    ["?: on one line, other branch", "int x = 1\n+ (one() > 1 ? 10 : 20); // 2"],
    ["a switch expression on one line", "int x = 1\n+ switch (one()) { case 1 -> 10; default -> 20; }; // 2"],
    ["two of them on one line", "int x = 1\n+ (one() > a ? one() : 2) + (a > 0 && one() > 0 ? 3 : 4); // 2"],
    ["nested ones on one line", "int x = 1\n+ (a > 0 ? one() > 0 ? 1 : 2 : 3); // 2"],
    ["?: on one line in a return", "return 1\n+ (one() > a ? 10 : 20); // 2"],
    ["&& on one line in a condition", "if (b > 0\n& (a > 0 && one() > 0)) // 2\nb++;"],
    ["a branch that ends on the line of the next one", "int x = a > 0 ? one()\n+ 1 : one(); // 2"],
    ["the condition in a loop head", "for (int i = 0;\ni\n+ (one() > a ? 1 : 2) < 4; i++) // 12\nb++;"],
  ])("behind %s are hit whenever the statement gets there", (_name, body) => {
    expectMarkedLines(body);
  });

  it.each([
    ["the end of the try block", "try {\nb++; // 2\n} finally {\nb--; // 2\n}"],
    ["return with a value", "try {\nreturn one(); // 2\n} finally {\nb--; // 2\n}"],
    ["return in one branch", "try {\nif (a > 0) // 2\nreturn 1; // 1\nb++; // 1\n} finally {\nb--; // 2\n}\nreturn b; // 1"],
    ["break", "while (true) { // 2\ntry {\nbreak; // 2\n} finally {\nb--; // 2\n}\n}"],
    ["continue", "for (int i = 0; i < 3; i++) { // 8\ntry {\nif (i > a)\ncontinue; // 3\nb++; // 3\n} finally {\nb--; // 6\n}\n}"],
    ["jumps with a label", "outer:\nfor (int i = 0; i < 3; i++) { // 4\nwhile (true) {\ntry {\nif (i == 0)\ncontinue outer; // 2\nbreak outer; // 2\n} finally {\nb--; // 4\n}\n}\n}"],
    ["return through two of them", "try {\ntry {\nreturn b; // 2\n} finally {\nb++; // 2\n}\n} finally {\nb--; // 2\n}"],
    ["yield", "b = switch (a) {\ncase 0 -> {\ntry {\nyield one(); // 1\n} finally {\nb++; // 1\n}\n}\ndefault -> 1; // 1\n};"],
    ["break that the block replaces", "while (true) {\ntry {\nbreak; // 2\n} finally {\nreturn b; // 2\n}\n}"],
    ["continue that the block replaces", "for (int i = 0; i < 3; i++) {\ntry {\ncontinue; // 3\n} finally {\nif (i >= a) // 3\nbreak; // 2\n}\n}"],
    ["a jump on the line of the block", "for (int i = 0; i < 3; i++) {\ntry { continue; } finally { b++; } // 6\n}"],
  ])("in and before a finally block are hit once per pass, left by %s", (_name, body) => {
    expectMarkedLines(body);
  });

  it("in finally blocks of methods without a value, constructors and initializer blocks are hit once per pass", () => {
    expectMarkedSource(`public class Main {
  static class Box {
    static int n;
    static {
      for (int i = 0; i < 3; i++) {
        try {
          if (i == 1) // 3
            continue; // 1
          n++; // 2
        } finally {
          n += 2; // 3
        }
      }
    }
    int v;
    {
      do {
        try {
          break; // 2
        } finally {
          v++; // 2
        }
      } while (true);
    }
    Box(int a) {
      try {
        if (a > 0)
          return; // 1
        v = a; // 1
      } finally {
        v++; // 2
      }
    }
  }
  static void leave() {
    try {
      return; // 1
    } finally {
      System.out.println(Box.n); // 1
    }
  }
  public static void main(String[] args) {
    new Box(0);
    new Box(1);
    leave();
  }
}
`);
  });

  it.each([
    ["the end of a statement in front of the next one", "int x = b\n+ one(); x = 2; // 2"],
    ["the end of a statement whose branch starts there", "int x = b\n+ (a > 0 ? one() : 2); x = 2; // 2"],
    ["&& on lines of their own", "boolean x = b > 0\n&& a > 0 // 2\n&& one() > 0; // 1"],
    ["the last statement of a nested branch", "if (a > 0) {\nif (b > 0)\nb++; // 1\n} else b--;"],
    ["branches on lines of their own", "int x = a > 0\n? one() // 1\n: one(); // 1"],
    ["a branch that starts on the line before", "int x = a > 0 ? 1 +\none() // 1\n: 2;"],
    ["a single operand", "int x =\nb; // 2\nx = b +\n3; // 2\nreturn\nx; // 2"],
    // Loops as the first statement of a method or branch.
    ["a do loop at the start", "do { a = a\n+ 1; } while (a < 3); // 5\na = 9; // 2"],
    ["an endless loop at the start", "for (; ; a++) { a = a\n+ 1; if (a > 2) break; } // 4\na = 9; // 2"],
    ["a do loop at the start of a branch", "if (a > 0) {\ndo { b = b\n+ 1; } while (b < 3); // 2\n}"],
    ["a do loop completely below its first line", "do { for (;\na < 0; ) { } a++; } while (a < 3); // 5"],
    // The statement in front of the next one on the line jumps away.
    ["a do condition in front of a statement", "do { a++; } while (a\n< 3); a = 9; // 5"],
    ["a do condition in front of a statement that is never reached", "do { if (a == 2) return a; a++; } while (a\n< 5); a = 9; // 3\nreturn a;"],
    ["a while condition in front of a statement", "while (a++\n< 3); a = 9; // 7"],
    ["a return in front of a statement", "if (a > 0) { return 1\n+ 2; } int y = 4; // 2\nreturn y;"],
  ])("stay on the line: %s", (_name, body) => {
    expectMarkedLines(body);
  });

  describe("on a line that starts with a call are hit before the call", () => {
    const run = (body: string, members: string, ...lines: number[]) => {
      const source = `public class Main {\n  public static void main(String[] args) {\n${body}\n  }\n${members}\n}\n`;
      const session = start(source);
      const out: string[] = [];
      for (;;) {
        const { step } = continueJavaDebugSession(session, { breakpoints: at(...lines) });
        const text = getJavaDebugStdout(session, step).replaceAll("\n", ";");
        out.push(step.halted ? `end ${text}` : `${format(step).replace("Main:", "")} ${text}`.trim());
        if (step.halted) return { out, session, step };
      }
    };
    const f = "static int f() {\nSystem.out.println(\"f\");\nreturn 1;\n}";

    it.each([
      ["in an assignment", "int x =\nf() + 1;", [4, 7], ["4", "7", "end f;"]],
      ["as an argument", "System.out.println(\nf());", [4, 7], ["4", "7", "end f;1;"]],
      ["in a condition", "if (\nf() > 5) { }", [4, 7], ["4", "7", "end f;"]],
      ["with breakpoints on both lines of the statement", "int x =\nf();\nx = 2;", [3, 4, 8, 5], ["4", "8", "5 f;", "end f;"]],
      ["in a loop", "int n = 0;\nwhile (\nf() + n < 3) n++;", [5], ["5", "5 f;", "5 f;f;", "end f;f;f;"]],
    ])("%s", (_name, body, lines, hits) => {
      expect(run(body, f, ...lines).out).toEqual(hits);
    });

    it("in a return whose method fails", () => {
      const { out, step } = run("g();", "static int g() {\nreturn\nf();\n}\nstatic int f() {\nreturn 1 / 0;\n}", 7);
      expect(out).toEqual(["7", "end "]);
      expect(step.trap?.kind).toBe("ArithmeticException");
    });

    it("also when it creates an object", () => {
      const session = start("public class Main {\n  public static void main(String[] args) {\nMain m =\nnew Main();\nm = null;\n  }\n}\n");
      const before = session.steps[0]!.heapSnapshot.objects.length;
      const { step } = continueJavaDebugSession(session, { breakpoints: at(4) });
      expect(format(step)).toBe("Main:4");
      expect(step.heapSnapshot.objects.length).toBe(before);
    });

    it("again after going back", () => {
      const { session } = run("int x =\nf();\nx = 2;", f, 3, 4);
      while (session.currentIndex > 0) stepJavaDebugBack(session);
      expect(format(continueJavaDebugSession(session, { breakpoints: at(3, 4) }).step)).toBe("Main:4");
      expect(continueJavaDebugSession(session, { breakpoints: at(3, 4) }).step.halted).toBe(true);
    });
  });

  it("are hit behind a call that takes more steps than are recorded", () => {
    const session = start(`public class Main {
  static int slow() {
    int n = 0;
    while (n < 3000) {
      n++;
    }
    return n;
  }
  public static void main(String[] args) {
    int x = slow()
      + 1; x = 2;
  }
}
`);
    let result = continueJavaDebugSession(session, { breakpoints: at(11) });
    while (result.paused) result = continueJavaDebugSession(session, { breakpoints: at(11) });
    expect(format(result.step)).toBe("Main:11");
    expect(continueJavaDebugSession(session, { breakpoints: at(11) }).step.halted).toBe(true);
  });

  it("are hit once for several statements on one line", () => {
    const session = start(
      "public class Main {\n  static void f() {\n  }\n  public static void main(String[] args) {\n    int a = 1;\n    f(); f(); a = 2;\n    a = 3;\n  }\n}\n",
    );
    const breakpoints = at(6, 7);
    expect(format(continueJavaDebugSession(session, { breakpoints }).step)).toBe("Main:6");
    expect(format(continueJavaDebugSession(session, { breakpoints }).step)).toBe("Main:7");
  });

  it("stay and are reported if nothing can stop after them", () => {
    const session = start(source);
    const other = new Set([1]);
    const breakpoints = new Map([
      [MAIN, new Set([20])],
      ["ws:///Fremd.java", other],
    ]);
    const resolved = resolveJavaBreakpoints(session, breakpoints);
    expect(resolved.breakpoints).toEqual(breakpoints);
    expect(resolved.unreachable).toEqual([{ uri: MAIN, line: 20 }]);
  });
});

describe("state of each recorded step", () => {
  it("keeps the output once instead of a copy per step", () => {
    const session = start(
      'public class Main {\n  public static void main(String[] args) {\n    for (int i = 0; i < 300; i++) {\n      System.out.println("0123456789");\n    }\n  }\n}\n',
    );
    const end = continueJavaDebugSession(session).step;
    const longTexts = session.steps.filter((s) =>
      Object.values(s).some((v) => typeof v === "string" && v.length > 100),
    );
    expect(longTexts).toEqual([]);
    expect(getJavaDebugStdout(session, end)).toBe("0123456789\n".repeat(300));
    const third = session.steps.filter((s) => s.line === 4)[2]!;
    expect(getJavaDebugStdout(session, third)).toBe("0123456789\n".repeat(2));
  });

  it("knows what was drawn up to then", () => {
    const session = start(
      "public class Main {\n  public static void main(String[] args) {\n    Turtle t = new Turtle();\n    t.forward(50);\n    t.right(90);\n    t.forward(10);\n  }\n}\n",
    );
    runToEnd(session);
    const byLine = (line: number) => session.steps.find((s) => s.line === line)!;
    expect([3, 4, 5, 6, 7].map((line) => byLine(line).hasStageOutput)).toEqual([
      false,
      false,
      true,
      true,
      true,
    ]);
    const packets = [4, 5, 6, 7].map((line) => getJavaDebugStagePackets(session, byLine(line)));
    const counts = packets.map((p) => p.length);
    expect(counts).toEqual([...new Set(counts)].sort((a, b) => a - b));
    expect(packets[3]!.slice(0, counts[1])).toEqual(packets[1]);
  });

  it("tells a pause in a long run from a breakpoint and from the end", () => {
    const session = start(
      "public class Main {\n  public static void main(String[] args) {\n    int s = 0;\n    for (int i = 0; i < 1500; i++) {\n      s += i;\n    }\n    s = 1;\n  }\n}\n",
    );
    const breakpoints = new Map([[MAIN, new Set([7])]]);
    expect(continueJavaDebugSession(session, { breakpoints }).paused).toBe(true);
    const atBreakpoint = continueJavaDebugSession(session, { breakpoints });
    expect([format(atBreakpoint.step), atBreakpoint.paused]).toEqual(["Main:7", false]);
    const end = continueJavaDebugSession(session, { breakpoints });
    expect([end.step.halted, end.paused]).toEqual([true, false]);
  });
});

it("a session is current while its files are unchanged", () => {
  const main = "public class Main {\n  public static void main(String[] args) {\n    new A();\n  }\n}\n";
  const a = "public class A {\n}\n";
  const session = start(main, { "A.java": a });
  const files = [
    { uri: "ws:///A.java", source: a },
    { uri: MAIN, source: main },
  ];
  const isCurrent = (list: typeof files): boolean => isJavaDebugSessionCurrent(session, list);
  expect(isCurrent(files)).toBe(true);
  expect(isCurrent([...files, { uri: "ws:///Neu.java", source: "" }])).toBe(true);
  expect(isCurrent(files.map((f) => ({ ...f, source: f.source.replace(/\n/g, "\r\n") })))).toBe(true);
  expect(isCurrent([files[0]!, { uri: MAIN, source: `${main} ` }])).toBe(false);
  expect(isCurrent([files[1]!])).toBe(false);
  expect(isCurrent([{ uri: "ws:///Aneu.java", source: a }, files[1]!])).toBe(false);
});

describe("variable values", () => {
  /** `line: name=value …` for every step of a program. */
  function valuesOf(source: string): string[] {
    const session = start(source);
    runToEnd(session);
    return session.steps
      .filter((s) => !s.halted)
      .map((s) =>
        [`${s.line}:`, ...s.variableDiffs.map((v) => `${v.name}=${v.currentValue}`)].join(" "),
      );
  }

  it("shows numbers as objects with value and identity, and the variable of a loop over a list", () => {
    const values = valuesOf(`public class Main {
  public static void main(String[] args) {
    Integer a = 128;
    Integer b = 128;
    Double none = null;
    ArrayList<Double> list = new ArrayList<>();
    list.add(1.5);
    for (double d : list) {
      a++;
    }
  }
}
`);
    const all = values.join("\n");
    const [, first, second] = /a=128 \(Integer #(\d+)\)[^]*b=128 \(Integer #(\d+)\)/.exec(all) ?? [];
    expect(first).toBeDefined();
    expect(second).not.toBe(first);
    expect(all).toContain("none=null");
    expect(all).toContain(" d=1.5");
    expect(all).toMatch(/a=129 \(Integer #\d+\)/);
    expect(all).not.toContain("$");
  });

  it("follows the iterator of an own class, also when it ends the loop", () => {
    const session = start(`import java.util.Iterator;
public class Main {
  static class Bereich implements Iterable<Integer>, Iterator<Integer> {
    int i = 0;
    public Iterator<Integer> iterator() {
      return this;
    }
    public boolean hasNext() {
      return i < 1;
    }
    public Integer next() {
      i++;
      return i;
    }
  }
  public static void main(String[] args) {
    Bereich b = new Bereich();
    int s = 0;
    for (int x : b) {
      s += x;
    }
    s = 5;
  }
}
`);
    const steps = runToEnd(session).join(" ").replaceAll("Main:", "");
    // As in Java 25: back on line 19 after each of the four calls.
    expect(steps).toContain("18 19 6 19< 9 19< 12 13 19< 20 19 9 19< 22");
  });

  it("shows variables of another case once they are assigned", () => {
    const source = (selector: number): string => `public class Main {
  public static void main(String[] args) {
    int x = ${selector};
    switch (x) {
      case 0:
        int q = 5;
        x++;
      case 1:
        x = 7;
        if (x > 0) {
          q = 6;
          x++;
        }
        q = 8;
        x--;
      default:
        x = 0;
    }
    x = 1;
  }
}
`;
    expect(valuesOf(source(1))).toEqual([
      "3:",
      "4: x=1",
      "9: x=1",
      "10: x=7",
      "11: x=7",
      "12: x=7 q=6",
      "14: x=8 q=6",
      "15: x=8 q=8",
      "17: x=7 q=8",
      "19: x=0",
      "20: x=1",
    ]);
    expect(valuesOf(source(0)).slice(0, 5)).toEqual([
      "3:",
      "4: x=0",
      "6: x=0",
      "7: x=0 q=5",
      "9: x=1 q=5",
    ]);
  });

  it("does not show a variable whose assignment was skipped by && or ||", () => {
    const source = (selector: number): string => `public class Main {
  public static void main(String[] args) {
    int x = ${selector};
    switch (x) {
      case 0:
        int q = 5;
        break;
      default:
        boolean b = x == 99 && (q = 6) > 0;
        int z = 1;
        b = x == 99 || (q = 7) > 0;
        z = 2;
    }
  }
}
`;
    expect(valuesOf(source(1))).toEqual([
      "3:",
      "4: x=1",
      "9: x=1",
      "10: x=1 b=false",
      "11: x=1 b=false z=1",
      "12: x=1 q=7 b=true z=1",
      "14: x=1",
    ]);
    expect(valuesOf(source(99)).slice(3)).toEqual([
      "10: x=99 q=6 b=true",
      "11: x=99 q=6 b=true z=1",
      "12: x=99 q=6 b=true z=1",
      "14: x=99",
    ]);
  });

  it("shows a variable without initial value from its first assignment on, in every pass", () => {
    const source = `public class Main {
  public static void main(String[] args) {
    int a;
    for (int i = 0; i < 2; i++) {
      int b;
      if (i == 0) {
        a = 7;
      }
      b = i > 0 ? 3 : 4;
      a = b;
    }
  }
}
`;
    expect(valuesOf(source)).toEqual([
      "3:",
      "4:",
      "5: i=0",
      "6: i=0",
      "7: i=0",
      "9: a=7 i=0",
      "10: a=7 i=0 b=4",
      "4: a=4 i=0",
      "5: a=4 i=1",
      "6: a=4 i=1",
      "9: a=4 i=1",
      "10: a=4 i=1 b=3",
      "4: a=3 i=1",
      "12: a=3",
    ]);
  });

  it("shows pattern variables only where the pattern has matched and the name is in scope", () => {
    const source = `public class Main {
  static int laenge(Object o) {
    if (!(o instanceof String t) || t.isEmpty()) {
      return 0;
    }
    return t.length();
  }
  public static void main(String[] args) {
    {
      int d1 = 111; int d2 = 222; int d3 = 333; int d4 = 444;
    }
    Object o = Integer.valueOf(7);
    if (o instanceof String s) {
      o = "nie";
    } else {
      o = "abc";
    }
    if (o instanceof String s && s.length() > 5) {
      o = "nie";
    } else {
      o = "";
    }
    while (o instanceof String s) {
      o = null;
    }
    laenge("");
    laenge("ab");
  }
}
`;
    const values = valuesOf(source).map((v) => v.replace(/ o=(?:7 \(Integer #\d+\)|\S+)/, ""));
    expect(values).toEqual([
      "10:",
      "12:",
      "13:",
      "16:",
      "18:",
      "21:",
      "23:",
      '24: s=""',
      "23:",
      "26:",
      "3:",
      "4:",
      "27:",
      "3:",
      '6: t="ab"',
      "28:",
    ]);
  });

  it("shows the pattern variable of a loop behind the loop", () => {
    const values = valuesOf(`public class Main {
  static int f(Object o) {
    while (!(o instanceof String s)) {
      o = "ab";
    }
    int a = s.length();
    for (int i = 0; !(o instanceof String t); i++) {
      o = "abc";
    }
    do {
      o = "abcd";
    } while (!(o instanceof String u));
    return a + t.length() + u.length();
  }
  public static void main(String[] args) {
    f("x");
    f(1);
  }
}
`).map((v) => v.replace(/ o=\S+( \(Integer #\d+\))?/, ""));
    expect(values).toEqual([
      "16:",
      "3:",
      '6: s="x"',
      '7: s="x" a=1',
      '11: s="x" a=1 t="x"',
      '12: s="x" a=1 t="x"',
      '13: s="x" a=1 t="x" u="abcd"',
      "17:",
      "3:",
      "4:",
      "3:",
      '6: s="ab"',
      '7: s="ab" a=2',
      '11: s="ab" a=2 t="ab"',
      '12: s="ab" a=2 t="ab"',
      '13: s="ab" a=2 t="ab" u="abcd"',
      "18:",
    ]);
  });

  it("goes from a switch over the enum itself to the case of the constant that is being created", () => {
    const values = valuesOf(`enum Ampel {
  ROT, GRUEN;
  int dauer;
  Ampel() {
    switch (this) {
      case ROT -> dauer = 30;
      case GRUEN -> dauer = 20;
    }
  }
}
public class Main {
  public static void main(String[] args) {
    int d = Ampel.GRUEN.dauer;
    System.out.println(d);
  }
}
`);
    expect(values.map((v) => v.replace(/ this=Objekt \S+/, ""))).toEqual([
      "13:", "5:", "6:", "9:", "5:", "7:", "9:", "13:", "14: d=20", "15: d=20",
    ]);
  });

  it("ends every pattern variable of a condition that uses the name twice", () => {
    const values = valuesOf(`public class Main {
  static void f(Object o) {
    if (o instanceof String c || !(o instanceof boolean[] c)) {
      int a = 1;
      return;
    }
    int n = c.length;
  }
  static void g(Object o) {
    if (!(o instanceof char[] c) && o instanceof boolean[] c) {
      return;
    }
    int c = 42;
    int after = c + 1;
  }
  public static void main(String[] args) {
    f("hello");
    f(new boolean[2]);
    g(new char[] { 'a' });
    g(new boolean[2]);
  }
}
`).map((v) => v.replace(/ o=(Objekt )?\S+/, "").replace(/Objekt \S+/, "Objekt"));
    expect(values).toEqual([
      "17:",
      "3:",
      "4:",
      "5: a=1",
      "18:",
      "3:",
      "7: c=Objekt",
      "8: c=Objekt n=2",
      "19:",
      "10:",
      "13:",
      "14: c=42",
      "15: c=42 after=43",
      "20:",
      "10:",
      "11: c=Objekt",
      "21:",
    ]);
  });

  /** The expected lines are those of the Java 25 debugger. */
  it("ends a pattern variable whose name is used again in a block, operand, case or loop", () => {
    const session = start(`public class Main {
  static int behindBlock(Object a, Object b) {
    if (a instanceof Integer s || !(b instanceof String t)) return 0;
    {
      if (!(a instanceof String s)) return 1;
      int m = s.length();
    }
    int n = t.length();
    return n;
  }
  static int behindOperators(Object a, Object b) {
    if (a instanceof Integer s || !(b instanceof String t)) return 0;
    boolean and = a instanceof String s && s.length() > 1;
    boolean or = !(a instanceof String s) || s.length() > 1;
    int which = a instanceof String s ? s.length() : 0;
    return which;
  }
  static void behindCase(Object o, int k) {
    switch (k) {
      case 1:
        if (!(o instanceof String s)) return;
        break;
      case 2: {
        if (!(o instanceof Integer s)) return;
        int v = s;
      }
      int after = 1;
    }
  }
  static int behindDo(Object a, Object b) {
    do {
    } while (!(b instanceof String t) || (a instanceof Integer s && false));
    int n = t.length();
    return n;
  }
  static int behindLoops(Object a, Object b) {
    for (int i = 0; !(b instanceof String t) || (a instanceof String s && s.length() + i < 3); i++) {
      int m = i;
    }
    while (!(b instanceof String u) || (a instanceof String s && s.isEmpty())) {
    }
    int n = t.length() + u.length();
    return n;
  }
  public static void main(String[] args) {
    behindBlock("hi", "ok");
    behindOperators("hi", "ok");
    behindCase(7, 2);
    behindDo(42, "ok");
    behindLoops("hi", "ok");
  }
}
`);
    const shown: string[] = [];
    for (let rec = session.steps[0]!; !rec.halted; rec = stepJavaDebugForward(session)) {
      const patterns = Object.keys(variables(rec)).filter((name) => ["s", "t", "u"].includes(name));
      if (rec.frameDepth > session.steps[0]!.frameDepth) shown.push([`${rec.line}:`, ...patterns.sort()].join(" "));
    }
    expect(shown).toEqual([
      "3:",
      "5: t",
      "6: s t",
      "8: t",
      "9: t",
      "12:",
      "13: t",
      "14: t",
      "15: t",
      "16: t",
      "19:",
      "24:",
      "25: s",
      "27:",
      "29:",
      "32:",
      "33: t",
      "34: t",
      "37:",
      "38:",
      "37:",
      "40: t",
      "42: t u",
      "43: t u",
    ]);
  });

  it("ends a pattern variable with a loop body that has no braces", () => {
    const session = start(`public class Main {
  static void p(Object o) {
    int i = 0;
    do if (!(o instanceof String s)) break;
    while (++i < 2);
    for (int k = 0; k < 2; k++)
      if (!(o instanceof String s)) continue;
    for (Object x : new Object[] {o, o})
      if (!(x instanceof String s)) continue;
    int after = 1;
  }
  public static void main(String[] args) {
    p("hi");
  }
}
`);
    const shown = new Set<string>();
    for (let rec = session.steps[0]!; !rec.halted; rec = stepJavaDebugForward(session)) {
      if ("s" in variables(rec)) shown.add(format(rec));
    }
    expect([...shown]).toEqual([]);
  });

  it("ends a pattern variable with its case, even when falling through", () => {
    const values = valuesOf(`public class Main {
  public static void main(String[] args) {
    Object o = "abc";
    switch (args.length) {
      case 0:
        int q = 1;
        if (!(o instanceof String c)) {
          return;
        }
        q = c.length();
      default:
        q = 2;
    }
  }
}
`);
    expect(values.slice(2)).toEqual([
      '6: o="abc"',
      '7: o="abc" q=1',
      '10: o="abc" q=1 c="abc"',
      '12: o="abc" q=3',
      '14: o="abc"',
    ]);
  });

  it("keeps the variables of a block visible while its last statement calls a method", () => {
    const session = start(`import java.util.ArrayList;
public class Main {
  static class Box {
    void ping() {
      int n = 1;
    }
  }
  public static void main(String[] args) {
    if (true) {
      Box b = new Box();
      b.ping();
    }
    ArrayList<Integer> l = new ArrayList<>();
    if (true) {
      int a = 99;
      l.add(a, 1);
    }
  }
}
`);
    runToEnd(session);
    const inPing = session.steps.find((s) => s.line === 5)!;
    const caller = inPing.heapSnapshot.stackFrames.find((f) => f.depth === inPing.frameDepth - 1)!;
    expect(caller.locals.map((l) => l.name)).toEqual(["args", "b"]);
    const last = session.steps.at(-1)!;
    expect(last.trap?.kind).toBe("IndexOutOfBoundsException");
    expect(last.variableDiffs.map((v) => `${v.name}=${v.currentValue}`)).toContain("a=99");
  });

  it("knows the array type of pattern variables", () => {
    const session = start(`public class Main {
  static void f(Object o) {
    if (o instanceof char[] c) {
      int n = c.length;
    }
  }
  static void g(Object o) {
    if (o instanceof String c || !(o instanceof boolean[] c)) {
      return;
    }
    int n = c.length;
  }
  public static void main(String[] args) {
    f(new char[] { 'a', 'b' });
    g(new boolean[] { true, false });
  }
}
`);
    runToEnd(session);
    /** The array `c` refers to on `line`. */
    const arrayAt = (line: number): string | undefined => {
      const { frameDepth, heapSnapshot } = session.steps.find((s) => s.line === line)!;
      const frame = heapSnapshot.stackFrames.find((f) => f.depth === frameDepth)!;
      const value = frame.locals.find((l) => l.name === "c")!.value;
      const array = heapSnapshot.objects.find((o) => value.kind === "ref" && o.objId === value.objId)!;
      return `${array.className} ${array.adtSummary}`;
    };
    expect(arrayAt(4)).toBe("char[] ['a', 'b']");
    expect(arrayAt(11)).toBe("boolean[] [true, false]");
  });

  it("shows the same variables when going back", () => {
    const session = start(`public class Main {
  public static void main(String[] args) {
    for (int i = 0; i < 3; i++) {
      switch (i) {
        case 0:
          int q = 5;
        case 1:
          q = i;
        default:
          int r = i;
      }
    }
  }
}
`);
    const show = (s: DebugStepRecord): string =>
      `${s.line}: ${s.variableDiffs.map((v) => `${v.name}=${v.currentValue}`).join(" ")}`;
    const forward = [show(session.steps[0]!)];
    while (!session.vm.isHalted) {
      forward.push(show(stepJavaDebugForward(session)));
      // One step back and forward again must not disturb what is known about the variables.
      stepJavaDebugBack(session);
      expect(show(stepJavaDebugForward(session))).toBe(forward.at(-1));
    }
    const back = [forward.at(-1)!];
    while (session.currentIndex > 0) back.unshift(show(stepJavaDebugBack(session)!));
    expect(back).toEqual(forward);
    expect(forward).toContain("10: i=1 q=1");
    expect(forward).toContain("10: i=2");
  });

  it("shows char and boolean values as they are written in Java", () => {
    const session = start(`public class Main {
  static class Kiste {
    char zeichen = 'x';
    boolean voll = true;
    boolean[] fach = new boolean[2];
  }
  static void f(char p, boolean b) {
    b = !b;
  }
  public static void main(String[] args) {
    char c = 'A';
    c++;
    char neu = '\\n';
    boolean ja = c == 'B';
    char[] wort = { 'h', 'i' };
    boolean[][] feld = new boolean[1][2];
    for (char z : wort) {
      f(z, ja);
    }
    Kiste k = new Kiste();
    int zahl = c;
  }
}
`);
    runToEnd(session);
    const shown = new Set(
      session.steps.flatMap((s) => s.variableDiffs.map((v) => `${v.name}=${v.currentValue}`)),
    );
    for (const expected of [
      "c='A'",
      "c='B'",
      "neu='\\n'",
      "ja=true",
      "z='h'",
      "p='i'",
      "b=true",
      "b=false",
      "zahl=66",
    ]) {
      expect([...shown]).toContain(expected);
    }
    const last = session.steps.findLast((s) => s.line === 22)!.heapSnapshot;
    const summaries = last.objects.map((o) =>
      o.fields.length > 0
        ? o.fields.map((f) => `${f.name}=${formatHeapValueDe(f.value)}`).join(" ")
        : `${o.className} ${o.adtSummary}`,
    );
    expect(summaries).toContain("char[] ['h', 'i']");
    expect(summaries.filter((s) => s === "boolean[] [false, false]")).toHaveLength(2);
    expect(summaries).toContainEqual(expect.stringMatching(/^zeichen='x' voll=true fach=/));
  });
});

describe("names of the virtual machine stay hidden", () => {
  /** Everything a learner can read in any step: frames, variables, objects, changes, incidents. */
  function shownNames(session: JavaDebugSession): Set<string> {
    const names = new Set<string>();
    runToEnd(session);
    for (const step of session.steps) {
      const snapshot = step.heapSnapshot;
      names.add(step.displayMethodName).add(step.lineText).add(snapshot.methodName);
      for (const frame of snapshot.stackFrames) {
        names.add(frame.methodName);
        for (const local of frame.locals) names.add(local.name);
      }
      for (const v of step.variableDiffs) names.add(v.name);
      for (const obj of snapshot.objects) {
        names.add(obj.className);
        for (const field of obj.fields) names.add(field.name);
      }
      for (const diff of step.heapDiffs) names.add(diff.summaryDe);
      for (const p of step.pointerIncidents) names.add(p.titleDe).add(p.messageDe);
    }
    return names;
  }
  const internal = (names: Set<string>) => [...names].filter((n) => /\$|<init>|\br\d+\b/.test(n));

  it("in a static method without parameters and variables", () => {
    const session = start(`public class Main {
  static int wert = 5;
  static void drucke() {
    wert = wert * 2;
    System.out.println("Wert=" + wert);
  }
  public static void main(String[] args) {
    drucke();
  }
}
`);
    expect(internal(shownNames(session))).toEqual([]);
    const inMethod = session.steps.filter((s) => s.displayMethodName === "Main.drucke");
    expect(inMethod.map((s) => [s.line, s.variableDiffs])).toEqual([
      [4, []],
      [5, []],
      [6, []],
    ]);
  });

  it("in overriding methods, which share no object by accident", () => {
    const session = start(
      `public class Main {
  public static void main(String[] args) {
    Tier t = new Hund();
    t.bewege();
    int weit = t.schritte;
    String text = "" + t;
  }
}
`,
      {
        "Tier.java": "public abstract class Tier {\n  int schritte;\n  abstract void bewege();\n}\n",
        "Katze.java": "public class Katze extends Tier {\n  void bewege() {\n  }\n}\n",
        "Hund.java":
          'public class Hund extends Tier {\n  void bewege() {\n    schritte += 2;\n    schritte += 1;\n  }\n  public String toString() {\n    schritte += 1;\n    return "Hund";\n  }\n}\n',
      },
    );
    expect(internal(shownNames(session))).toEqual([]);
    const incidents = session.steps.flatMap((s) => s.pointerIncidents.map((p) => p.kind));
    expect(incidents).not.toContain("ALIASING_MUTATION");
    const inside = session.steps.find((s) => format(s) === "Hund:4")!;
    expect(inside.heapSnapshot.stackFrames.map((f) => f.methodName)).toEqual([
      "Main.main",
      "Hund.bewege",
    ]);
  });

  it("when a call on null fails before it reaches the overriding method", () => {
    const session = start(
      "public class Main {\n  static class A {\n    void f() {\n    }\n  }\n  static class B extends A {\n    void f() {\n    }\n  }\n  public static void main(String[] args) {\n    A a = args.length > 5 ? new B() : null;\n    a.f();\n  }\n}\n",
    );
    expect(internal(shownNames(session))).toEqual([]);
    const last = session.steps.at(-1)!;
    expect(last.trap).not.toBeNull();
    expect(last.heapSnapshot.methodName).toBe("Main.main");
  });

  it("in library methods that call back into the program", () => {
    const session = start(`public class Main {
  static class Zahl implements ComparableContent<Zahl> {
    int wert;
    Zahl(int w) {
      wert = w;
    }
    public boolean isLess(Zahl z) {
      return wert < z.wert;
    }
    public boolean isEqual(Zahl z) {
      return wert == z.wert;
    }
    public boolean isGreater(Zahl z) {
      return wert > z.wert;
    }
  }
  public static void main(String[] args) {
    BinarySearchTree<Zahl> baum = new BinarySearchTree<>();
    baum.insert(new Zahl(5));
    baum.insert(new Zahl(3));
  }
}
`);
    expect(internal(shownNames(session))).toEqual([]);
    const inside = session.steps.find((s) => s.line === 8)!;
    expect(
      inside.heapSnapshot.stackFrames.map((f) => [f.methodName, f.locals.map((l) => l.name)]),
    ).toEqual([
      ["Main.main", ["args", "baum"]],
      ["Zahl.isLess", ["this", "z"]],
    ]);
  });

  it("in records, enums, constructors and files without a class", () => {
    const types = `enum Farbe {
  ROT(1), BLAU(2);
  final int wert;
  Farbe(int w) {
    wert = w;
  }
}
record Paar(Farbe farbe, Wort wort) {}
class Wort {
  int n;
  Wort(int n) {
    this.n = n;
  }
  public String toString() {
    n++;
    return "Wort";
  }
}
`;
    const body = 'Farbe f = Farbe.BLAU;\n    String s = "" + new Paar(f, new Wort(3));\n    int ende = 1;';
    const inClass = start(
      `public class Main {\n  public static void main(String[] args) {\n    ${body}\n  }\n}\n${types}`,
    );
    const names = shownNames(inClass);
    expect(internal(names)).toEqual([]);
    for (const expected of ["name", "ordinal", "wert", "Wort (Konstruktor)", "Wort.toString"]) {
      expect([...names]).toContain(expected);
    }

    const session = start(`int summe = 1;\nvoid main() {\n    ${body}\n    summe = f(2);\n}\nint f(int n) {\n  summe++;\n  return n;\n}\n${types}`, {}, "compact_source");
    const compact = shownNames(session);
    expect(internal(compact)).toEqual([]);
    for (const expected of ["main", "f", "summe", "Hauptprogramm"]) {
      expect([...compact]).toContain(expected);
    }
    expect(session.steps.at(-1)).toMatchObject({ halted: true, displayMethodName: "Programm" });
  });

  it("but objects that only a hidden frame refers to still count as reachable", () => {
    const session = start(`public class Main {
  static class Wort {
    public String toString() {
      int n = 1;
      return "w";
    }
  }
  record Paar(Wort links, Wort rechts) {}
  public static void main(String[] args) {
    String s = "" + new Paar(new Wort(), new Wort());
  }
}
`);
    runToEnd(session);
    const inside = session.steps.find((s) => s.line === 4)!;
    const objects = inside.heapSnapshot.objects.filter((o) => o.kind !== "array_1d");
    expect(objects.map((o) => [o.className, o.reachable])).toEqual([
      ["Paar", true],
      ["Wort", true],
      ["Wort", true],
    ]);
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

/** Lines and variables were compared with the debugger of Java 25. */
describe("Java debugger follows jumps, finally and initializers (#221)", () => {
  /** `Main.f 3: a=1` per step; steps in the middle of a line after a call are left out. */
  function trace(session: JavaDebugSession): string[] {
    const out: string[] = [];
    for (let rec = session.steps[0]!; !rec.halted; rec = stepJavaDebugForward(session)) {
      if (rec.returnedFrom !== null) continue;
      const vars = Object.entries(variables(rec)).map(([name, v]) => `${name}=${v.replace(/ #\d+/, "")}`);
      out.push(`${rec.displayMethodName} ${rec.line}: ${vars.join(" ")}`.trimEnd());
    }
    return out;
  }

  it.each([
    ["while across lines, left by continue", "int i = 0;\nwhile (i++\n< 2) {\ntry {\ncontinue;\n} finally {\ni = i + 0;\n}\n}", "3 4 7 9 4 7 9 4 12"],
    ["while across lines, left by break", "int i = 0;\nwhile (\ni++ < 5\n) {\ntry {\nif (i == 2) break;\n} finally {\ni = i + 0;\n}\n}\ni = 9;", "3 4 8 10 11 4 8 10 13 14"],
    ["for across lines", "int s = 0;\nfor (int i = 0; i\n< 2; i++) {\ntry {\ncontinue;\n} finally {\ns = i;\n}\n}", "3 4 7 9 5 4 7 9 5 4 12"],
    ["for each across lines", "int[] a = {1, 2};\nfor (int x :\na) {\ntry {\nif (x == 2) return;\n} finally {\na[0] = x;\n}\n}", "3 4 7 9 10 4 7 9 7"],
    ["loop without a body in a finally block", "int i = 0;\ntry {\nreturn;\n} finally {\nwhile (i++\n< 2);\n}", "3 5 7 7 7 5"],
  ])("stops at every pass and every jump in front of a finally block: %s", (_name, body, lines) => {
    expect(linesOf(body)).toBe(lines);
  });

  it("creates the constants of an enum when it is used for the first time", () => {
    const members = "enum Farbe {\nROT(1), BLAU(2);\nint wert;\nFarbe(int w) {\nwert = w;\n}\n}\n";
    expect(linesOf("int x = 1;\nFarbe f = Farbe.ROT;\nx = f.wert;\nf = Farbe.BLAU;", members)).toBe("3 4 12 13 12 13 4< 5 6 7");
  });

  it("stops at a jump and then in the finally block it leaves, without the variables of the try block", () => {
    const session = start(`public class Main {
  static int s = 1;
  static int jumps(int x) {
    for (int i = 0; i < 2; i++) {
      try {
        int a = x;
        if (i == 0)
          continue;
        s += a;
        break;
      } finally {
        s += 1;
      }
    }
    int y = switch (x) {
      case 1: {
        try {
          int b = 5;
          yield b;
        } finally {
          s += 2;
        }
      }
      default:
        yield 0;
    };
    outer:
    for (int k = 0; k < 3; k++) {
      for (int m : new int[] {7, 8}) {
        if (k == 0) continue outer;
        break outer;
      }
    }
    try {
      int c = y;
      return c + s;
    } finally {
      s = 0;
    }
  }
  public static void main(String[] args) {
    System.out.println(jumps(1));
  }
}
`);
    expect(trace(session).filter((l) => l.startsWith("Main.jumps"))).toEqual([
      "Main.jumps 4: x=1",
      "Main.jumps 6: x=1 i=0",
      "Main.jumps 7: x=1 i=0 a=1",
      "Main.jumps 8: x=1 i=0 a=1",
      "Main.jumps 12: x=1 i=0",
      "Main.jumps 4: x=1 i=0",
      "Main.jumps 6: x=1 i=1",
      "Main.jumps 7: x=1 i=1 a=1",
      "Main.jumps 9: x=1 i=1 a=1",
      "Main.jumps 10: x=1 i=1 a=1",
      "Main.jumps 12: x=1 i=1",
      "Main.jumps 15: x=1",
      "Main.jumps 18: x=1",
      "Main.jumps 19: x=1 b=5",
      "Main.jumps 21: x=1",
      "Main.jumps 28: x=1 y=5",
      "Main.jumps 29: x=1 y=5 k=0",
      "Main.jumps 30: x=1 y=5 k=0 m=7",
      "Main.jumps 28: x=1 y=5 k=0",
      "Main.jumps 29: x=1 y=5 k=1",
      "Main.jumps 30: x=1 y=5 k=1 m=7",
      "Main.jumps 31: x=1 y=5 k=1 m=7",
      "Main.jumps 35: x=1 y=5",
      "Main.jumps 36: x=1 y=5 c=5",
      "Main.jumps 38: x=1 y=5",
      "Main.jumps 36: x=1 y=5 c=5",
    ]);
  });

  it("stops in initializer blocks, field values, default methods and synchronized blocks", () => {
    const session = start(`interface Shape {
  int sides();
  default int twice() {
    int n = sides();
    return n * 2;
  }
}
class Figure {
  int a = 1;
  {
    int h = a + 1;
    a = h * 2;
  }
  Figure(int p) {
    a += p;
  }
}
class Square extends Figure implements Shape {
  int b = a * 10;
  Square() {
    super(3);
    b++;
  }
  public int sides() {
    synchronized (this) {
      return 4;
    }
  }
}
public class Main {
  public static void main(String[] args) {
    Square q = new Square();
    System.out.println(q.b + q.twice());
    assert q.b > 0;
    System.out.println("Ende");
  }
}
`);
    expect(trace(session)).toEqual([
      "Main.main 32:",
      "Square (Konstruktor) 21: this=Objekt",
      "Figure (Konstruktor) 9: this=Objekt p=3",
      "Figure (Konstruktor) 11: this=Objekt p=3",
      "Figure (Konstruktor) 12: this=Objekt p=3 h=2",
      "Figure (Konstruktor) 15: this=Objekt p=3",
      "Figure (Konstruktor) 16: this=Objekt p=3",
      "Square (Konstruktor) 19: this=Objekt",
      "Square (Konstruktor) 22: this=Objekt",
      "Square (Konstruktor) 23: this=Objekt",
      "Main.main 33: q=Objekt",
      "Shape.twice 4: this=Objekt",
      "Square.sides 25: this=Objekt",
      "Square.sides 26: this=Objekt",
      "Shape.twice 5: this=Objekt n=4",
      "Main.main 34: q=Objekt",
      "Main.main 35: q=Objekt",
      "Main.main 36: q=Objekt",
    ]);
  });

  it("keeps the variables of a try block apart from pattern variables with the same name in finally", () => {
    const session = start(`public class Main {
  static int text(Object b) {
    try {
      int s = 1;
      return s;
    } finally {
      if (b instanceof String s)
        System.out.println(s);
    }
  }
  static void loop(Object b) {
    for (int i = 0; i < 2; i++) {
      try {
        int s = 4;
        if (i == 0) continue;
        System.out.println(s);
      } finally {
        System.out.println(b instanceof String s && s.length() > 2 ? s : "-");
      }
    }
  }
  public static void main(String[] args) {
    System.out.println(text("world"));
    loop("abc");
  }
}
`);
    const steps = trace(session);
    expect(steps.filter((l) => l.startsWith("Main.text"))).toEqual([
      'Main.text 4: b="world"',
      'Main.text 5: b="world" s=1',
      'Main.text 7: b="world"',
      'Main.text 8: b="world" s="world"',
      'Main.text 5: b="world" s=1',
    ]);
    expect(steps.filter((l) => l.startsWith("Main.loop 15"))).toEqual([
      'Main.loop 15: b="abc" i=0 s=4',
      'Main.loop 15: b="abc" i=1 s=4',
    ]);
    expect(session.steps.at(-1)!.halted).toBe(true);
  });

  it("stops in static blocks with their variables, but not on start values", () => {
    const session = start(`class Counter {
  static int first = 5;
  static {
    int half = first / 2;
    first = half;
  }
  static int next() {
    return ++first;
  }
}
public class Main {
  public static void main(String[] args) {
    int a = Counter.next();
    System.out.println(a);
  }
}
`);
    expect(trace(session)).toEqual([
      "Main.main 13:",
      "Counter (static-Block) 4:",
      "Counter (static-Block) 5: half=2",
      "Counter (static-Block) 6: half=2",
      "Counter.next 8:",
      "Main.main 14: a=3",
      "Main.main 15: a=3",
    ]);
    const { breakpoints } = resolveJavaBreakpoints(session, new Map([[MAIN, new Set([5])]]));
    expect([...breakpoints.get(MAIN)!]).toEqual([5]);

    let back = session.steps[session.currentIndex]!;
    while (back.line !== 5) back = stepJavaDebugBack(session)!;
    expect(variables(back)).toEqual({ half: "2" });
    expect(variables(stepJavaDebugBack(session)!)).toEqual({});
  });

  it("starts in main(String[]) and not in another method called main, also in a superclass", () => {
    const session = start(`class Base {
  static void main(int x) {
    System.out.println(x);
  }
  public static void main(String[] args) {
    int a = args.length;
    main(a);
  }
}
public class Main extends Base {
  static void main() {
    System.out.println("no");
  }
}
`);
    expect(trace(session)).toEqual(["Base.main 6:", "Base.main 7: a=0", "Base.main 3: x=0", "Base.main 4: x=0", "Base.main 8: a=0"]);
  });
});

describe("Java debugger and exceptions (#222)", () => {
  // The order of the lines was compared with the debugger of OpenJDK 25.
  it("goes on in the catch and finally blocks that run", () => {
    const session = start(`public class Main {
  static int teile(int n) {
    try {
      if (n == 5) {
        throw new IllegalStateException("fünf");
      }
      return 10 / n;
    } catch (ArithmeticException e) {
      System.out.println("null");
      return -1;
    } finally {
      System.out.println("fertig");
    }
  }
  static int tief(int n) {
    int r = teile(n) + 1;
    return r;
  }
  public static void main(String[] args) {
    int a = teile(0);
    try {
      a = tief(5);
    } catch (IllegalStateException e) {
      a = 3;
    }
    a = tief(2);
  }
}
`);
    expect(runToEnd(session).map((s) => s.replace("Main:", "")).join(" ")).toBe(
      "20 4 7 8 9 10 12 10 20< 22 16 4 5 12 13 23 24 26 16 4 7 12 7 16< 17 26< 27",
    );
  });

  it("shows the caught exception as a variable of the catch block only", () => {
    const session = start(`public class Main {
  public static void main(String[] args) {
    int n = 0;
    try {
      n = 1 / n;
    } catch (ArithmeticException e) {
      n = 2;
    }
    n = 3;
  }
}
`);
    const seen: string[] = [];
    for (let rec = session.steps[0]!; !rec.halted; rec = stepJavaDebugForward(session)) {
      seen.push(`${rec.line} ${Object.keys(variables(rec)).join(",")}`);
    }
    expect(seen).toEqual(["3 ", "5 n", "6 n", "7 n,e", "9 n", "10 n"]);
  });

  it("ends at the line that threw, although a finally block still ran", () => {
    const source = `public class Main {
  static void pruefe(int n) {
    try {
      if (n > 1) throw new IllegalArgumentException("zu groß");
    } finally {
      System.out.println("fertig");
    }
  }
  public static void main(String[] args) {
    pruefe(2);
  }
}
`;
    const session = start(source);
    runToEnd(session);
    const end = session.steps.at(-1)!;
    expect(end.trap).toMatchObject({ kind: "IllegalArgumentException", message: "zu groß" });
    expect(end.trapLocation).toEqual({ uri: MAIN, line: 4 });
    expect(session.steps[0]!.trapLocation).toBeNull();

    const res = executeJavaRequest({
      version: WORKER_PROTOCOL_VERSION,
      requestId: 1,
      kind: "java:run",
      source,
      uri: MAIN,
      compilationMode: "standard",
    });
    expect(res).toMatchObject({
      result: {
        trap: { kind: "IllegalArgumentException", message: "zu groß" },
        trapLocation: { uri: MAIN, line: 4 },
      },
    });
  });

  it("shows an own getMessage() that Java calls at the end, step by step", () => {
    const session = start(`public class Main {
  static int zahl = 0;
  static class Fehler extends RuntimeException {
    public String getMessage() {
      Main.zahl++;
      System.out.println("gefragt " + Main.zahl);
      return "Text " + Main.zahl;
    }
  }
  public static void main(String[] args) {
    throw new Fehler();
  }
}
`);
    runToEnd(session);
    expect(session.steps.map((rec) => rec.line)).toEqual([11, 5, 6, 7, 11]);
    expect(session.steps.map((rec) => rec.trap?.message)).toEqual([undefined, undefined, undefined, undefined, "Text 1"]);
    expect(session.steps.map((rec) => getJavaDebugStdout(session, rec))).toEqual(["", "", "", "gefragt 1\n", "gefragt 1\n"]);
    expect(session.steps.at(-1)!.trapLocation).toEqual({ uri: MAIN, line: 11 });
  });

  it("shows a printed stack trace from the step that prints it", () => {
    const session = start(`public class Main {
  public static void main(String[] args) {
    Exception e = new Exception("a");
    e.printStackTrace();
    int n = 1;
  }
}
`);
    runToEnd(session);
    const printed = session.steps.map((rec) => getJavaDebugStderr(session, rec) !== "");
    expect(printed).toEqual([false, false, true, true, true]);
    expect(getJavaDebugStderr(session, session.steps.at(-1)!)).toBe(
      "java.lang.Exception: a\n\tat Main.main(Main.java:3)\n",
    );
  });

  it("steps back over an exception", () => {
    const session = start(`public class Main {
  public static void main(String[] args) {
    int n = 0;
    try {
      n = 1 / n;
    } catch (ArithmeticException e) {
      n = 2;
    }
  }
}
`);
    runToEnd(session);
    const lines = [];
    while (session.currentIndex > 0) lines.push(stepJavaDebugBack(session)!.line);
    expect(lines).toEqual([9, 7, 6, 5, 3]);
  });
});

describe("breakpoints on the ways of an exception", () => {
  it("stop once per pass in try, catch, finally and behind them", () => {
    const source = `public class Main {
  static void pruefe(int n) {
    if (n % 2 == 1)
      throw new IllegalArgumentException("ungerade " +
        n);
  }
  public static void main(String[] args) {
    int fehler = 0;
    for (int i = 0; i < 4; i++) {
      try {
        pruefe(i);
        continue;
      } catch (IllegalArgumentException e) {
        fehler = fehler + 1;
      } finally {
        System.out.println(i);
      }
      System.out.println(fehler);
    }
  }
}
`;
    expect(hitsPerLine(source, [3, 4, 5, 11, 12, 13, 14, 16, 18])).toEqual({
      3: 4, 4: 2, 5: 2, 11: 4, 12: 2, 13: 2, 14: 2, 16: 4, 18: 2,
    });
  });

  it("stop once per pass of a loop with a broken head that is continued, caught in and left by exceptions", () => {
    const source = `public class Main {
  static int teile(int a, int b) {
    return a / b;
  }
  static void suche(int[] werte) {
    int summe = 0;
    for (int i = 0;
         teile(6, 3 - i) > 0;
         i++) {
      try {
        if (i == 0)
          continue;
        summe += teile(
          werte[i],
          i - 1);
      } catch (ArithmeticException e) {
        summe += 100;
      } finally {
        summe += 1;
      }
    }
  }
  public static void main(String[] args) {
    try {
      suche(new int[] {4, 5, 6});
    } catch (ArithmeticException |
             IllegalStateException e) {
      System.out.println(e.getMessage());
    } finally {
      System.out.println("fertig");
    }
  }
}
`;
    // Passes 0, 1 and 2 are continued, caught and normal; the condition of pass 3 throws.
    expect(hitsPerLine(source, [3, 7, 8, 9, 11, 12, 13, 14, 15, 16, 17, 19, 26, 28, 30])).toEqual({
      3: 6, 7: 1, 8: 4, 9: 3, 11: 3, 12: 1, 13: 2, 14: 2, 15: 2, 16: 1, 17: 1, 19: 3, 26: 1, 28: 1, 30: 1,
    });
    const session = start(source);
    const lines: (number | null)[] = [];
    for (let step = session.steps[0]!; !step.halted; step = stepJavaDebugForward(session)) {
      if (step.returnedFrom === null) lines.push(step.line);
    }
    expect(lines).toEqual([
      25, 6, 7, 8, 3, 11, 12, 19, 9, 8, 3, 11, 13, 3, 16, 17, 19, 20, 9, 8, 3, 11, 13, 3, 19, 20, 9, 8, 3, 26, 28, 30, 31, 32,
    ]);
  });
});

describe("Java debugger and lambda expressions (#224)", () => {
  const SOURCE = `import java.util.*;
public class Main {
  int feld = 1;
  static int doppelt(int n) {
    return n * 2;
  }
  void tu() {
    int plus = 4;
    Runnable r = () -> feld += plus;
    r.run();
  }
  public static void main(String[] args) {
    ArrayList<Integer> liste = new ArrayList<>();
    liste.add(3);
    liste.add(1);
    int faktor = 10;
    liste.forEach(x -> {
      int y = doppelt(x);
      System.out.println(y * faktor);
    });
    liste.sort((a, b) -> a - b);
    Comparator<Integer> c = Comparator.comparing(Main::doppelt);
    c.compare(1, 2);
    new Main().tu();
  }
}
`;
  const describeStep = (rec: DebugStepRecord): string => {
    const vars = Object.entries(variables(rec))
      .filter(([name]) => name !== "this" && name !== "args" && name !== "liste" && name !== "c")
      .map(([k, v]) => `${k}=${v.replace(/ \(Integer #\d+\)| #\d+$/, "")}`);
    return [format(rec), ...vars.sort()].join(" ");
  };

  it("steps into and out of the lambda expression and shows its variables and the captured ones", () => {
    const session = start(SOURCE);
    const seen: string[] = [];
    for (let rec = session.steps[0]!; !rec.halted; rec = stepJavaDebugForward(session)) seen.push(describeStep(rec));
    expect(seen).toEqual([
      "Main:13", "Main:14", "Main:15", "Main:16",
      "Main:17 faktor=10",
      "Main:18 faktor=10 x=3",
      "Main:5 n=3",
      "Main:18< faktor=10 x=3",
      "Main:19 faktor=10 x=3 y=6",
      "Main:20 faktor=10 x=3 y=6",
      "Main:18 faktor=10 x=1",
      "Main:5 n=1",
      "Main:18< faktor=10 x=1",
      "Main:19 faktor=10 x=1 y=2",
      "Main:20 faktor=10 x=1 y=2",
      "Main:21 faktor=10",
      "Main:21 a=1 b=3",
      "Main:22 faktor=10",
      "Main:23 faktor=10",
      "Main:5 n=1",
      "Main:5 n=2",
      "Main:24 faktor=10",
      "Main:3",
      "Main:24< faktor=10",
      "Main:8",
      "Main:9 plus=4",
      "Main:10 plus=4 r=Objekt",
      "Main:9 plus=4",
      "Main:11 plus=4 r=Objekt",
      "Main:25 faktor=10",
    ]);
  });

  it("goes back into and out of the lambda expression", () => {
    const session = start(SOURCE);
    const forward = [describeStep(session.steps[0]!)];
    while (!stepJavaDebugForward(session).halted) forward.push(describeStep(session.steps[session.currentIndex]!));
    const back: string[] = [];
    while (session.currentIndex > 0) back.unshift(describeStep(stepJavaDebugBack(session)!));
    expect(back).toEqual(forward);
  });

  it("stops at a breakpoint in the lambda expression once per call", () => {
    const session = start(SOURCE);
    const breakpoints = new Map([[MAIN, new Set([9, 19])]]);
    const hits: string[] = [];
    for (;;) {
      const { step } = continueJavaDebugSession(session, { breakpoints });
      if (step.halted) break;
      hits.push(`${describeStep(step)} ${step.heapSnapshot.stackFrames.map((f) => f.methodName).join(" > ")}`);
    }
    expect(hits).toEqual([
      "Main:19 faktor=10 x=3 y=6 Main.main > Main.main (Lambda)",
      "Main:19 faktor=10 x=1 y=2 Main.main > Main.main (Lambda)",
      "Main:9 plus=4 Main.main > Main.tu",
      "Main:9 plus=4 Main.main > Main.tu > Main.tu (Lambda)",
    ]);
  });

  it("draws a function with what it has captured and hides helper objects", () => {
    const session = start(`import java.util.function.*;
public class Main {
  public static void main(String[] args) {
    String gruss = "Hallo ";
    Function<String, String> f = name -> gruss + name;
    Runnable leer = () -> { };
    System.out.println(f.apply("Ada"));
  }
}
`);
    let rec = session.steps[0]!;
    while (rec.line !== 7) rec = stepJavaDebugForward(session);
    const functions = rec.heapSnapshot.objects.filter((o) => o.kind === "function");
    expect(functions.map((o) => [o.className, o.fields.map((f) => f.name)])).toEqual([
      ["Funktion (Zeile 5)", ["gruss"]],
      ["Funktion (Zeile 6)", []],
    ]);
    expect(rec.heapSnapshot.objects.filter((o) => o.className.includes("$"))).toEqual([]);
    expect(rec.pointerIncidents).toEqual([]);
  });
});

describe("the closing brace of a finally block", () => {
  const inLoop = (body: string): string => `for (int i = 0; i < 2; i++) {\n${body}\n}`;
  const caught = (body: string): string => `try {\n${body}\n} catch (RuntimeException e) {\n}`;
  const divide = "a = 1 / a;";
  // The program starts with `int a = 0;` in line 3. A debugger for real Java visits the same lines,
  // but shows a jump only after the finally block. Here it also comes before, where it is written.
  it.each([
    ["the end of the block", "try {\na = 1;\n} finally {\na = 2;\n}\na = 3;", "3 5 7 8 9 10"],
    ["an exception that goes on", caught(`try {\n${divide}\n} finally {\na = 2;\n}\na = 3;`), "3 6 8 9 11 13"],
    ["a caught exception", `try {\n${divide}\n} catch (RuntimeException e) {\na = 1;\n} finally {\na = 2;\n}\na = 3;`, "3 5 6 7 9 10 11 12"],
    ["return in the finally block", caught(`try {\n${divide}\n} finally {\nreturn;\n}`), "3 6 8"],
    ["continue", inLoop("try {\nif (i == 0)\ncontinue;\na++;\n} finally {\na += 2;\n}"), "3 4 6 7 10 4 6 8 10 11 4 13"],
    ["break", inLoop("try {\nif (i == 1)\nbreak;\na++;\n} finally {\na += 2;\n}"), "3 4 6 8 10 11 4 6 7 10 13"],
    ["one block around another", "try {\ntry {\na = 1;\n} finally {\na = 2;\n}\n} finally {\na = 3;\n}", "3 6 8 9 11 12 13"],
    ["an exception through both", caught(`try {\ntry {\n${divide}\n} finally {\na = 2;\n}\n} finally {\na = 3;\n}`), "3 7 9 10 12 13 14 16"],
    ["one block in another", "try {\na = 1;\n} finally {\ntry {\na = 2;\n} finally {\na = 3;\n}\n}", "3 5 8 10 11 12 13"],
    ["an empty block", "try {\na = 1;\n} finally {\n}\na = 3;", "3 5 8 9"],
    ["an empty block and an exception", caught(`try {\n${divide}\n} finally {\n}\na = 3;`), "3 6 10 12"],
    ["an empty block behind catch", "try {\na = 1;\n} catch (RuntimeException e) {\n} finally {\n}\na = 3;", "3 5 8 9 10"],
  ])("is reached like in Java: %s", (_name, body, lines) => {
    const code = `int a = 0;\n${body}`;
    expect(linesOf(code)).toBe(lines);
    const visited = lines.split(" ").slice(1).map(Number);
    const source = `public class Main {\n  public static void main(String[] args) {\n${code}\n  }\n}\n`;
    const visits = Object.fromEntries(visited.map((line) => [line, visited.filter((l) => l === line).length]));
    expect(hitsPerLine(source, Object.keys(visits).map(Number))).toEqual(visits);
  });

  it("passes a breakpoint on when the block is empty", () => {
    const session = start("public class Main {\n  public static void main(String[] args) {\n    int a = 0;\n    try {\n      a = 1;\n    } finally {\n    }\n    a = 2;\n  }\n}\n");
    expect(continueJavaDebugSession(session, { breakpoints: new Map([[MAIN, new Set([7])]]) }).step.line).toBe(8);
  });
});

describe("Java debugger with cycles and very many objects", () => {
  it("draws objects that lead to each other", () => {
    const session = start(`import java.util.ArrayList;
public class Main {
  public static void main(String[] args) {
    ArrayList<Object> liste = new ArrayList<>();
    liste.add(liste);
    Object[] feld = { liste, null };
    feld[1] = feld;
    Exception a = new Exception("a"), b = new Exception("b", a);
    a.initCause(b);
    System.out.println(liste);
  }
}
`);
    let rec = session.steps[0]!;
    while (!rec.halted) {
      rec = stepJavaDebugForward(session);
      expect(computeHeapLayout(rec.heapSnapshot, rec.pointerIncidents).boxes.length).toBeLessThan(20);
    }
    expect(rec.trap).toBeNull();
    expect(getJavaDebugStdout(session, rec)).toBe("[(this Collection)]\n");
  });

  it("pauses early instead of blocking the page while it looks at 100,000 objects again and again", () => {
    const session = start(`public class Main {
  public static void main(String[] args) {
    String[] teile = "a".repeat(100000).split("");
    int summe = 0;
    for (int i = 0; i < 100000; i++) {
      summe = summe + i;
    }
  }
}
`);
    const { step, paused } = continueJavaDebugSession(session);
    expect(paused).toBe(true);
    expect(step.heapSnapshot.totalLiveObjects).toBeGreaterThan(100_000);
    expect(session.steps.length).toBeLessThan(200);
    computeHeapLayout(step.heapSnapshot, step.pointerIncidents);
    expect(stepJavaDebugForward(session).vmStepIndex).toBeGreaterThan(step.vmStepIndex);
  }, 30_000);
});
