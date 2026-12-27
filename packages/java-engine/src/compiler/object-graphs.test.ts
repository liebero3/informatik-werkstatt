import { describe, expect, it, vi } from "vitest";
import { captureHeapSnapshot, detectPointerIncidents } from "../inspector/index.js";
import { compileAndRunJavaWithStdlib } from "../stdlib/index.js";
import type { CompileAndRunOptions } from "./run.js";

// Programs build cycles and very long chains of objects. Whatever follows them has to come to an
// end within the limits of the program. A loop in JavaScript that does not would block this test:
// no limit reaches it.

vi.setConfig({ testTimeout: 60_000 });

const LINKS = 100_000;

const DECLARATIONS = `
  import java.util.*;
  record Glied(Object next, int n) { }
  class Knoten { Object next; int n; Knoten(Object next, int n) { this.next = next; this.n = n; } }
  class Fehler extends RuntimeException {
    Throwable next;
    Fehler(Throwable next) { this.next = next; }
    public Throwable getCause() { return next; }
  }`;

/** Java code that builds `o`: two objects that lead to each other, or a long chain. */
const GRAPHS: Readonly<Record<string, Readonly<Record<"cycle" | "chain", string>>>> = {
  causes: {
    cycle: `Error a = new Error("a"), o = new Error("b", a); a.initCause(o);`,
    chain: `Error o = new Error("a"); for (int i = 0; i < ${LINKS}; i++) { o = new Error("b", o); }`,
  },
  "causes of a failed start value": {
    cycle: `Error a = new ExceptionInInitializerError(), o = new ExceptionInInitializerError("b");
      try { a.initCause(o); o.initCause(a); } catch (IllegalStateException e) { }`,
    chain: `Error o = new Error("a"); for (int i = 0; i < ${LINKS}; i++) { o = new ExceptionInInitializerError(o); }`,
  },
  "causes from an own getCause()": {
    cycle: `Fehler a = new Fehler(null), o = new Fehler(a); a.next = o;`,
    chain: `Fehler o = null; for (int i = 0; i < ${LINKS}; i++) { o = new Fehler(o); }`,
  },
  lists: {
    cycle: `ArrayList<Object> a = new ArrayList<>(), o = new ArrayList<>(); a.add(o); o.add(a);`,
    chain: `ArrayList<Object> o = null; for (int i = 0; i < ${LINKS}; i++) { ArrayList<Object> a = new ArrayList<>(); a.add(o); o = a; }`,
  },
  maps: {
    cycle: `HashMap<String, Object> a = new HashMap<>(), o = new HashMap<>(); a.put("a", o); o.put("a", a);`,
    chain: `HashMap<String, Object> o = null; for (int i = 0; i < ${LINKS / 5}; i++) { HashMap<String, Object> a = new HashMap<>(); a.put("a", o); o = a; }`,
  },
  records: {
    cycle: `ArrayList<Object> a = new ArrayList<>(); Glied o = new Glied(a, 1); a.add(o);`,
    chain: `Glied o = null; for (int i = 0; i < ${LINKS}; i++) { o = new Glied(o, i); }`,
  },
  objects: {
    cycle: `Knoten a = new Knoten(null, 1), o = new Knoten(a, 2); a.next = o;`,
    chain: `Knoten o = null; for (int i = 0; i < ${LINKS}; i++) { o = new Knoten(o, i); }`,
  },
  arrays: {
    cycle: `Object[] a = new Object[1], o = { a }; a[0] = o;`,
    chain: `Object[] o = null; for (int i = 0; i < ${LINKS}; i++) { o = new Object[] { o }; }`,
  },
  texts: {
    cycle: `String o = "ab"; for (int i = 0; i < 18; i++) { o = o + o; }`,
    chain: `String o = ""; for (int i = 0; i < ${LINKS}; i++) { o = i % 2 == 0 ? o + "a" : "a" + o; }`,
  },
};

/** Everything that may follow the objects. A stack overflow is what Java reports as well. */
const USES: readonly string[] = [
  `String s = "" + x;`,
  `x.hashCode();`,
  `x.equals(Main.graph());`,
  `String s = String.format("%s|%10s", x, x);`,
  `ArrayList<Object> l = new ArrayList<>(); l.add(x); l.indexOf(Main.graph());`,
  `HashMap<Object, Object> m = new HashMap<>(); m.put(x, x); m.get(x);`,
  `new Error(new Error("" + x));`,
  `if (x instanceof Throwable) { ((Throwable) x).printStackTrace(); }`,
  `for (int i = 0; i < 300; i++) { int[] unused = new int[1000]; }`,
];

const program = (graph: string): string => `${DECLARATIONS}
  public class Main {
    static Object graph() { ${graph} return o; }
    public static void main(String[] args) throws Throwable {
      Object x = graph();
      ${USES.map((use) => `try { ${use} } catch (StackOverflowError e) { }`).join("\n      ")}
      System.out.print("Ende");
      if (x instanceof Throwable) { throw (Throwable) x; }
      throw new Error("" + x.hashCode());
    }
  }`;

function run(graph: string, options: CompileAndRunOptions) {
  const res = compileAndRunJavaWithStdlib([{ uri: "ws:///Main.java", source: program(graph) }], options);
  expect(res.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  return res;
}

const CASES = Object.entries(GRAPHS).flatMap(([name, graphs]) =>
  (["cycle", "chain"] as const).map((shape) => [`${shape} of ${name}`, graphs[shape]] as const),
);

describe("cycles and long chains of objects", () => {
  it.each(CASES)("%s: every use ends", (_name, graph) => {
    const res = run(graph, { stepBudget: 100_000_000, heap: { gcEveryNAllocs: 50_000 } });
    expect(res.exitStatus).toBe("trap");
    expect(res.stdout).toBe("Ende");
  });

  it.each(CASES)("%s: the limits of the program apply", (_name, graph) => {
    const steps = run(graph, { stepBudget: 1_000_000 });
    expect(["trap", "step_limit"]).toContain(steps.exitStatus);
    expect(steps.stepsExecuted).toBeLessThanOrEqual(1_000_000);
    const time = run(graph, { stepBudget: Number.MAX_SAFE_INTEGER, timeLimitMs: 200 });
    expect(["trap", "time_limit"]).toContain(time.exitStatus);
  });

  it.each(CASES)("%s: the debugger shows the objects", (_name, graph) => {
    const res = run(`${graph} Object[] halt = new Object[0]; halt[0] = o;`, { debug: true, stepBudget: 100_000_000 });
    expect(res.trap?.kind).toBe("ArrayIndexOutOfBoundsException");
    const snapshot = captureHeapSnapshot(res.vm!, res.artifact!, { readString: res.readString! });
    expect(snapshot.objects.length).toBeGreaterThan(0);
    detectPointerIncidents(snapshot, snapshot);
    for (let i = Math.min(100, res.stepsExecuted); i > 0; i--) expect(res.vm!.stepBack()).toBe(true);
  });
});
