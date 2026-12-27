import { describe, expect, it } from "vitest";
import { findTrapLocation, ValueTag } from "../bytecode/index.js";
import { compileAndRunJavaWithStdlib } from "../stdlib/index.js";
import type { CompileAndRunOptions } from "./run.js";

// What programs print in all the ways out of `try`, `catch` and `finally` is compared with real
// Java in `oracle-differential.test.ts`. This file covers what the workshop adds to it.

const URI = "ws:///Main.java";

function run(source: string, options: CompileAndRunOptions = {}) {
  const res = compileAndRunJavaWithStdlib([{ uri: URI, source }], options);
  expect(res.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  return res;
}

function runBody(body: string, options: CompileAndRunOptions = {}) {
  return run(`public class Main {\n  public static void main(String[] args) {\n${body}\n  }\n}\n`, options);
}

/** Kind, text and line of the error that ended the program. */
function errorOf(res: ReturnType<typeof run>) {
  const trap = res.trap!;
  const location = findTrapLocation(res.artifact!.lineTable, trap, res.vm!.getCallStackSnapshot());
  return { kind: trap.kind, message: trap.message, line: location?.line };
}

/** Tries to survive in every way a program could: `catch`, `finally` and starting over. */
const STUBBORN = (body: string): string => `
    while (true) {
      try {
        try { ${body} } catch (Throwable t) { System.out.print(""); } finally { args = null; }
      } catch (Error | RuntimeException e) { continue; } finally { continue; }
    }`;

describe("limits of the workshop cannot be caught", () => {
  it("number of steps", () => {
    const res = runBody(STUBBORN("while (true) { }"), { stepBudget: 100_000 });
    expect(res.exitStatus).toBe("step_limit");
    expect(res.stepsExecuted).toBe(100_000);
  });

  it("number of steps while only exceptions are thrown", () => {
    const res = runBody(STUBBORN("throw new RuntimeException();"), { stepBudget: 100_000 });
    expect(res.exitStatus).toBe("step_limit");
  });

  it("time", () => {
    const res = runBody(STUBBORN("int[] a = new int[1]; a[1] = 0;"), {
      timeLimitMs: 200,
      stepBudget: Number.MAX_SAFE_INTEGER,
    });
    expect(res.exitStatus).toBe("time_limit");
  });

  it("amount of output, also of printStackTrace()", () => {
    for (const body of ['System.out.println("Hallo Welt");', "throw new Exception();"]) {
      const res = runBody(
        `while (true) { try { ${body} } catch (Exception e) { e.printStackTrace(); } catch (Error e) { } finally { if (args == null) break; } }`,
        { stepBudget: Number.MAX_SAFE_INTEGER, timeLimitMs: 20_000 },
      );
      expect(res.exitStatus, body).toBe("output_limit");
      expect(Math.max(res.stdout.length, res.stderr.length), body).toBe(2_000_000);
    }
  });

  it("memory", () => {
    const endlessList = `
      Object[] last = null;
      while (true) { Object[] next = new Object[100000]; next[0] = last; last = next; }`;
    const res = runBody(`try { ${endlessList} } catch (Throwable t) { System.out.println("gefangen"); } finally { System.out.println("finally"); }`, {
      stepBudget: 50_000_000,
    });
    expect(res.trap?.kind).toBe("OutOfMemoryError");
    expect(res.stdout).toBe("");
  });

  it("but an OutOfMemoryError the program throws itself can be caught", () => {
    const res = runBody('try { throw new OutOfMemoryError("voll"); } catch (Error e) { System.out.println(e); }');
    expect(res.stdout).toBe("java.lang.OutOfMemoryError: voll\n");
  });
});

describe("exceptions nobody catches", () => {
  it("show class, text and the line that created them", () => {
    const res = run(`public class Main {
  static class KontoException extends Exception {
    KontoException(String text) {
      super(text);
    }
  }
  static void abheben(int betrag) throws KontoException {
    try {
      if (betrag > 10) {
        throw new KontoException("Nur 10 Euro da");
      }
    } finally {
      System.out.println("fertig");
    }
  }
  public static void main(String[] args) throws Exception {
    abheben(20);
  }
}
`);
    expect(res.exitStatus).toBe("trap");
    expect(errorOf(res)).toEqual({ kind: "KontoException", message: "Nur 10 Euro da", line: 10 });
    expect(res.stdout).toBe("fertig\n");
  });

  it("keep the line of a runtime error that finally blocks pass on", () => {
    const res = runBody("int n = 0;\ntry {\n  n = 5 / n;\n} finally {\n  n = 1;\n}");
    expect(errorOf(res)).toMatchObject({ kind: "ArithmeticException", line: 5 });
  });

  it("keep the line of the first throw when a catch block throws them again", () => {
    const res = runBody('try {\n  Integer.parseInt("x");\n} catch (NumberFormatException e) {\n  throw e;\n}');
    expect(errorOf(res)).toEqual({ kind: "NumberFormatException", message: 'For input string: "x"', line: 4 });
  });

  it("need no text", () => {
    expect(errorOf(runBody("throw new IllegalStateException();"))).toEqual({
      kind: "IllegalStateException",
      message: "",
      line: 3,
    });
  });

  it("ask an overridden getMessage() for the text, even if that fails", () => {
    const own = (body: string): string =>
      `public class Main { static class E extends RuntimeException { public String getMessage() { ${body} } }
       public static void main(String[] args) { throw new E(); } }`;
    expect(errorOf(run(own('return "eigen";')))).toMatchObject({ kind: "E", message: "eigen" });
    expect(errorOf(run(own("throw new RuntimeException();")))).toMatchObject({ kind: "E", message: "" });
    expect(run(own("while (true) { }"), { stepBudget: 50_000 }).exitStatus).toBe("step_limit");
    const failing = run(own('System.out.println("gefragt"); throw this;'));
    expect(errorOf(failing)).toMatchObject({ kind: "E", message: "", line: 2 });
    expect(failing.stdout).toBe("gefragt\n");
  });

  it("show the cause when the initial value of a static field fails", () => {
    const res = run('public class Main {\n  static int n = Integer.parseInt("x");\n  public static void main(String[] args) { }\n}');
    expect(errorOf(res)).toMatchObject({ kind: "NumberFormatException", line: 2 });
  });
});

describe("calls that an exception ends", () => {
  it.each(["return;", "throw new RuntimeException();"])("keep no objects alive: %s", (end) => {
    const res = run(
      `public class Main {
  static void innen() { ${end} }
  static void mitte() {
    if (new int[1].length == 1) {
      ${Array.from({ length: 24 }, (_, i) => `int[] a${i} = new int[10000];`).join(" ")}
    }
    innen();
  }
  public static void main(String[] args) {
    try { mitte(); } catch (RuntimeException e) { }
    System.out.println(new int[200000].length);
    if (args == null) { ${Array.from({ length: 40 }, (_, i) => `int n${i} = ${i};`).join(" ")} }
  }
}`,
      { heap: { maxHeapBytes: 1_000_000 } },
    );
    expect(res.trap).toBeUndefined();
    expect(res.stdout).toBe("200000\n");
  });
});

describe("texts about null", () => {
  it("never name a variable of another method or an earlier value", () => {
    const res = run(`public class Main {
  static void andere(String fremd) {
    String a = fremd; String b = fremd; String c = fremd; String d = fremd; String e = fremd;
    System.out.println(a + b + c + d + e);
  }
  static void ziel(Integer[] zahlen) {
    for (int x : zahlen) { System.out.println(x); }
  }
  static void nachBlock(Integer[] zahlen, String[] args) {
    { String a = args[0]; String b = a; String c = a; String d = a; System.out.println(a + b + c + d); }
    for (int x : zahlen) { System.out.println(x); }
  }
  public static void main(String[] args) {
    andere("a");
    Integer[] zahlen = { null };
    try { ziel(zahlen); } catch (NullPointerException e) { System.out.println(e.getMessage()); }
    try { nachBlock(zahlen, new String[] { "b" }); } catch (NullPointerException e) { System.out.println(e.getMessage()); }
  }
}
`);
    // Java adds the numbers of its registers: because "<local1>[<local3>]" is null
    const text = 'Cannot invoke "java.lang.Integer.intValue()"';
    expect(res.stdout).toBe(`aaaaa\n${text}\nbbbb\n${text}\n`);
  });
});

describe("printStackTrace()", () => {
  it("prints calls and causes as Java does", () => {
    const res = run(`public class Main {
  static class Teil {
    int wert;
    Teil(int n) {
      wert = 10 / n;
    }
  }
  static void baue(int n) {
    try {
      new Teil(n);
    } catch (ArithmeticException e) {
      throw new IllegalArgumentException("n = " + n, e);
    }
  }
  public static void main(String[] args) {
    try {
      baue(0);
    } catch (RuntimeException e) {
      e.printStackTrace();
    }
  }
}
`);
    expect(res.exitStatus).toBe("ok");
    expect(res.stdout).toBe("");
    // Checked against OpenJDK 25.
    expect(res.stderr).toBe(`java.lang.IllegalArgumentException: n = 0
\tat Main.baue(Main.java:12)
\tat Main.main(Main.java:17)
Caused by: java.lang.ArithmeticException: / by zero
\tat Main$Teil.<init>(Main.java:5)
\tat Main.baue(Main.java:10)
\t... 1 more
`);
  });
});

describe("stepping back", () => {
  it("undoes throwing, unwinding and catching exactly", () => {
    const { vm } = run(
      `public class Main {
  static int n = 0;
  static void tief(int k) {
    try { if (k == 0) throw new IllegalStateException("x"); tief(k - 1); } finally { n = n * 2 + k; }
  }
  public static void main(String[] args) {
    try { tief(3); } catch (IllegalStateException e) { n = -n; }
    try { n = n / (n - n); } catch (ArithmeticException e) { n = 5; }
    throw new RuntimeException("" + n);
  }
}`,
      { debug: true, stepBudget: 0, deltaRingCapacity: 65_536 },
    );
    const state = (): string => {
      const calls = vm!.getCallStackSnapshot().map(({ functionId, pc }) => `${functionId}:${pc}`);
      const registers = calls.flatMap((_, depth) =>
        vm!.getLocalRegisterValues(depth).map(({ tag, num }) => (tag === ValueTag.UNINIT ? "-" : `${tag}/${num}`)),
      );
      return [vm!.isHalted, vm!.trap?.message, ...calls, ...registers].join(" ");
    };
    const forward = [state()];
    while (!vm!.isHalted) {
      vm!.stepForward();
      forward.push(state());
    }
    expect(vm!.trap).toMatchObject({ kind: "RuntimeException", message: "5" });
    const back = [state()];
    while (vm!.stepBack()) back.push(state());
    expect(back.reverse()).toEqual(forward);
  });
});

describe("programs without exceptions", () => {
  it("get no library code and no handlers", () => {
    const { artifact } = runBody('System.out.println("Hallo");');
    expect(artifact!.classNamesById).not.toContain("Throwable");
    expect(artifact!.program.functions.some((fn) => fn.handlers !== undefined)).toBe(false);
  });
});
