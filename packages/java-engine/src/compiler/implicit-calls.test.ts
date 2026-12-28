import { describe, expect, it } from "vitest";
import { ValueTag } from "../bytecode/index.js";
import { compileAndRunJavaWithStdlib } from "../stdlib/index.js";
import type { CompileAndRunOptions } from "./run.js";

// Code of the learner that runs without being called in the program: the workshop has to keep to
// all its limits there, too, and stepping back in the debugger has to undo it.

const FEHLER = "class Fehler extends RuntimeException { static int tief(int n) { return tief(n + 1) + 1; } }";

/** Every way to such code. `code` stands in a method with this result; `Main.zahl` counts. */
const WAYS: Readonly<Record<string, (code: string) => string>> = {
  "getMessage() of an exception nobody catches": (code) => `
    class E extends RuntimeException { public String getMessage() { ${code} return "e"; } }
    public class Main { static int zahl; public static void main(String[] a) { throw new E(); } }`,
  "getMessage() in printStackTrace()": (code) => `
    class E extends RuntimeException { public String getMessage() { ${code} return "e"; } }
    public class Main { static int zahl; public static void main(String[] a) { new E().printStackTrace(); } }`,
  "getCause() in printStackTrace()": (code) => `
    class E extends RuntimeException { public Throwable getCause() { ${code} return null; } }
    public class Main { static int zahl; public static void main(String[] a) { new E().printStackTrace(); } }`,
  "toString() of the cause in a constructor of an exception": (code) => `
    class E extends RuntimeException { public String toString() { ${code} return "e"; } }
    public class Main { static int zahl; public static void main(String[] a) { new RuntimeException(new E()); } }`,
  "toString() in println()": (code) => `
    class E { public String toString() { ${code} return "e"; } }
    public class Main { static int zahl; public static void main(String[] a) { System.out.println(new E()); } }`,
  "toString() in +": (code) => `
    class E { public String toString() { ${code} return "e"; } }
    public class Main { static int zahl; public static void main(String[] a) { String s = "x" + new E(); } }`,
  "toString() in String.format()": (code) => `
    class E { public String toString() { ${code} return "e"; } }
    public class Main { static int zahl; public static void main(String[] a) { String s = String.format("%s", new E()); } }`,
  "toString() in a list": (code) => `
    import java.util.ArrayList;
    class E { public String toString() { ${code} return "e"; } }
    public class Main { static int zahl; public static void main(String[] a) { ArrayList<E> l = new ArrayList<>(); l.add(new E()); String s = "" + l; } }`,
  "toString() of a component of a record": (code) => `
    class E { public String toString() { ${code} return "e"; } }
    record R(E e) { }
    public class Main { static int zahl; public static void main(String[] a) { String s = "" + new R(new E()); } }`,
  "equals() in a list": (code) => `
    import java.util.ArrayList;
    class E { public boolean equals(Object o) { ${code} return false; } }
    public class Main { static int zahl; public static void main(String[] a) { ArrayList<E> l = new ArrayList<>(); l.add(new E()); l.indexOf(new E()); } }`,
  "equals() in a record": (code) => `
    class E { public boolean equals(Object o) { ${code} return false; } }
    record R(E e) { }
    public class Main { static int zahl; public static void main(String[] a) { boolean b = new R(new E()).equals(new R(new E())); } }`,
  "hashCode() in a map": (code) => `
    import java.util.HashMap;
    class E { public int hashCode() { ${code} return 1; } }
    public class Main { static int zahl; public static void main(String[] a) { HashMap<E, String> m = new HashMap<>(); m.put(new E(), "x"); } }`,
  "isLess() in a search tree": (code) => `
    class E implements ComparableContent<E> {
      public boolean isLess(E e) { ${code} return false; }
      public boolean isGreater(E e) { return false; }
      public boolean isEqual(E e) { return true; }
    }
    public class Main { static int zahl; public static void main(String[] a) { BinarySearchTree<E> b = new BinarySearchTree<>(); b.insert(new E()); b.insert(new E()); } }`,
  "processMessage() in the network": (code) => `
    class S extends Server {
      S() { super(80); }
      public void processNewConnection(String ip, int port) { ${code} }
      public void processMessage(String ip, int port, String m) { }
      public void processClosingConnection(String ip, int port) { }
    }
    class C extends Client { C() { super("127.0.0.1", 80); } public void processMessage(String m) { } }
    public class Main { static int zahl; public static void main(String[] a) { new S(); new C(); } }`,
  "assertThrows()": (code) => `
    import static org.junit.jupiter.api.Assertions.*;
    import org.junit.jupiter.api.function.Executable;
    class E implements Executable { public void execute() { ${code} } }
    public class Main { static int zahl; public static void main(String[] a) { assertThrows(Fehler.class, new E()); } }`,
  "static initializer": (code) => `
    class E { static int n; static { if (Main.zahl == 0) { ${code} } } }
    public class Main { static int zahl; public static void main(String[] a) { E.n = 1; } }`,
};

const ENDLESS_OUTPUT = `String s = "x".repeat(5000); int i = 0; while (i == 0) { System.out.println(s); }`;
const ENDLESS_LIST = `Object[] last = null; int i = 0; while (i == 0) { Object[] next = new Object[1000]; next[0] = last; last = next; }`;

function run(source: string, options: CompileAndRunOptions) {
  const res = compileAndRunJavaWithStdlib([{ uri: "ws:///Main.java", source: `${source}\n${FEHLER}` }], options);
  expect(res.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  return res;
}

describe.each(Object.entries(WAYS))("%s", (_name, program) => {
  it("counts its steps", () => {
    const res = run(program("while (Main.zahl >= 0) { Main.zahl = 1; }"), { stepBudget: 20_000 });
    expect(res.exitStatus).toBe("step_limit");
    expect(res.stepsExecuted).toBe(20_000);
  });

  it("ends with the time and the output of the program", () => {
    const res = run(program("while (Main.zahl >= 0) { Main.zahl = 1; }"), {
      stepBudget: Number.MAX_SAFE_INTEGER,
      timeLimitMs: 20,
    });
    expect(res.exitStatus).toBe("time_limit");
    const loud = run(program(ENDLESS_OUTPUT), { stepBudget: Number.MAX_SAFE_INTEGER, timeLimitMs: 60_000 });
    expect(loud.exitStatus).toBe("output_limit");
    expect(loud.stdout.length).toBeLessThanOrEqual(2_000_000);
  });

  it("ends with the memory of the program", () => {
    const res = run(program(ENDLESS_LIST), { heap: { maxHeapBytes: 1_000_000 }, stepBudget: 1_000_000 });
    expect(res.trap?.kind).toBe("OutOfMemoryError");
  });

  it("can fail or call itself only once", () => {
    for (const code of [
      "if (Main.zahl >= 0) { Main.zahl++; throw new Fehler(); }",
      "Fehler.tief(0);",
    ]) {
      const res = run(program(code), { stepBudget: 1_000_000, maxCallDepth: 100 });
      expect(["trap", "ok"], code).toContain(res.exitStatus);
      expect(res.stepsExecuted, code).toBeLessThan(2_000);
    }
  });

  it("is undone when stepping back", () => {
    const { vm, runtime } = run(program('Main.zahl++; System.out.println("zahl=" + Main.zahl);'), {
      debug: true,
      stepBudget: 0,
      deltaRingCapacity: 65_536,
    });
    const state = (): string => {
      const calls = vm!.getCallStackSnapshot();
      const registers = calls.flatMap((_, depth) =>
        vm!.getLocalRegisterValues(depth).map(({ tag, num }) => (tag === ValueTag.UNINIT ? "-" : `${tag}/${num}`)),
      );
      return [vm!.isHalted, vm!.trap?.message, ...calls.map((c) => `${c.functionId}:${c.pc}`), ...registers].join(" ");
    };
    // Objects created again have new numbers.
    const withoutIds = (all: string[]): string[] => all.map((s) => s.replaceAll(new RegExp(`\\b${ValueTag.REF}/\\d+`, "g"), "ref"));
    const states = [state()];
    const forward = (): void => {
      while (!vm!.isHalted) {
        vm!.stepForward();
        states.push(state());
      }
    };
    forward();
    const first = [...states];
    expect(runtime!.getStdout()).toContain("zahl=1\n");
    // A few steps, then more and more: whatever is not undone changes what happens next.
    for (let steps = 1; steps < first.length; steps += 1 + (steps >> 3)) {
      for (let i = 0; i < steps; i++) {
        states.pop();
        expect(vm!.stepBack()).toBe(true);
        expect(state()).toBe(states.at(-1));
      }
      forward();
      expect(withoutIds(states)).toEqual(withoutIds(first));
    }
    expect(runtime!.getStdout()).not.toContain("zahl=2");
  });
});
