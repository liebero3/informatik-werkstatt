import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { compileAndRunJavaWithStdlib } from "../stdlib/index.js";
import { VmTrapKind } from "../vm/index.js";
import { compileAndRunJava, type CompileAndRunOptions } from "./index.js";

// Long runs are the point of this file; leave room for a busy machine.
vi.setConfig({ testTimeout: 30_000 });

setFlagsFromString("--expose-gc");
const freeMemory = runInNewContext("gc") as () => void;

const TIMED = { timeLimitMs: 20_000, stepBudget: Number.MAX_SAFE_INTEGER } as const;

function run(body: string, options: CompileAndRunOptions = {}) {
  const res = compileAndRunJava(
    `class Punkt { int x; Punkt next; }
public class Main {
  public static void main(String[] args) {
    ${body}
  }
}`,
    options,
  );
  expect(res.diagnostics).toEqual([]);
  return res;
}

describe("step limit without a time limit (server grader)", () => {
  it("still stops after exactly 5,000,000 steps by default", () => {
    const res = run(`while (true) { }`);
    expect(res.exitStatus).toBe("step_limit");
    expect(res.stepsExecuted).toBe(5_000_000);
  });

  it("still stops after exactly the given number of steps", () => {
    const res = run(`while (true) { System.out.print("x"); }`, { stepBudget: 50_000 });
    expect(res.exitStatus).toBe("step_limit");
    expect(res.stepsExecuted).toBe(50_000);
  });
});

describe("run with a time limit (browser)", () => {
  it("finishes a loop with two million rounds, using the same steps as without the limit", () => {
    const body = `long sum = 0;
    for (int i = 0; i < 2000000; i++) { sum += i; }
    System.out.println(sum);`;
    const res = run(body, TIMED);
    expect(res.exitStatus).toBe("ok");
    expect(res.stdout).toBe("1999999000000\n");
    expect(res.stepsExecuted).toBeGreaterThan(5_000_000);
    expect(res.stepsExecuted).toBe(
      run(body, { stepBudget: Number.MAX_SAFE_INTEGER }).stepsExecuted,
    );
  });

  it("stops an endless loop after the given time and keeps the output so far", () => {
    const res = run(`System.out.println("Start"); while (true) { }`, { ...TIMED, timeLimitMs: 50 });
    expect(res.exitStatus).toBe("time_limit");
    expect(res.stdout).toBe("Start\n");
  });

  it("looks at the clock often enough when single calls are slow", () => {
    const started = Date.now();
    const res = run(
      `String text = "a".repeat(100000);
    while (true) { text.split("(a|b)*c"); }`,
      { ...TIMED, timeLimitMs: 100 },
    );
    expect(res.exitStatus).toBe("time_limit");
    expect(Date.now() - started).toBeLessThan(15_000);
  });

  it("obeys a step limit exactly as well", () => {
    const res = run(`while (true) { System.out.print("x"); }`, { ...TIMED, stepBudget: 250_007 });
    expect(res.exitStatus).toBe("step_limit");
    expect(res.stepsExecuted).toBe(250_007);
  });

  it("stops when the output gets too long", () => {
    const res = run(`while (true) { System.out.println("Hallo"); }`, TIMED);
    expect(res.exitStatus).toBe("output_limit");
    expect(res.stdout.length).toBe(2_000_000);
    expect(res.stdout.startsWith("Hallo\nHallo\n")).toBe(true);
  });

  it("frees unused strings and objects, keeping the ones in use", () => {
    const res = run(
      `String[] kept = new String[1000];
    Punkt last = null;
    for (int i = 0; i < 700000; i++) {
      String s = "Text " + i;
      if (i % 700 == 0) { kept[i / 700] = s; }
      Punkt p = new Punkt();
      p.x = i;
      if (i % 1000 == 0) { p.next = last; last = p; }
    }
    int count = 0;
    while (last != null) { count++; last = last.next; }
    System.out.println(kept[0] + "|" + kept[999] + "|" + count);`,
      TIMED,
    );
    expect(res.trap).toBeUndefined();
    expect(res.stdout).toBe("Text 0|Text 699300|700\n");
    expect(res.vm!.heap.getStats().slotCount).toBeLessThan(400_000);
  });

  it.each([
    ["substring", "text.substring(5, 25)"],
    ["substring to the end", "text.substring(text.length() - 20)"],
    ["split", `text.split("#")[1]`],
    ["trim", `("     ".repeat(40000) + "ein Text mit Inhalt " + i).trim()`],
    ["format", `String.format("%.20s", text)`],
    ["format with an array", `String.format("%.20s", new String[] { text })`],
    ["replace", `text.replace("a".repeat(200000), "")`],
    ["substring in steps", "text; while (kept[i].length() > 50) { kept[i] = kept[i].substring(0, kept[i].length() / 2); }"],
    ["part inside a new text", `text.substring(5, 25) + "!"`],
    ["printed part", `""; System.out.print(text.substring(5, 25))`],
  ])("does not keep a whole long text alive for a short part: %s", (_name, part) => {
    freeMemory();
    const before = process.memoryUsage().heapUsed;
    const res = run(
      `String[] kept = new String[200];
    for (int i = 0; i < 200; i++) {
      String text = i + "#ein Abschnitt mit Text#" + "a".repeat(200000);
      kept[i] = ${part};
    }
    System.out.println(kept.length);`,
      { ...TIMED, stepBudget: 1_000_000 },
    );
    expect(res.stdout.endsWith("200\n")).toBe(true);
    res.runtime!.releaseUnusedText(res.vm!);
    freeMemory();
    // 200 whole texts would be 40 MB; at most 8 MB of unused text may wait to be freed.
    expect(process.memoryUsage().heapUsed - before).toBeLessThan(20_000_000);
  });

  it("does not keep a whole long text alive for a short text on the stage", () => {
    const written: string[] = [];
    const nothing = (): void => {};
    freeMemory();
    const before = process.memoryUsage().heapUsed;
    const res = compileAndRunJavaWithStdlib(
      `public class Main {
  public static void main(String[] args) {
    Turtle t = new Turtle();
    for (int i = 0; i < 200; i++) {
      String text = i + "#ein Abschnitt mit Text#" + "a".repeat(200000);
      t.write(text.substring(0, 30));
    }
  }
}`,
      {
        ...TIMED,
        turtlePort: {
          x: 0, y: 0, heading: 0, isPenDown: true,
          forward: nothing, backward: nothing, left: nothing, right: nothing, turnTo: nothing,
          moveTo: nothing, jumpTo: nothing, home: nothing, penUp: nothing, penDown: nothing,
          setColor: nothing, setWidth: nothing, beginFill: nothing, endFill: nothing, dot: nothing,
          circle: nothing,
          write: (text) => { written.push(text); },
        },
      },
    );
    expect(res.exitStatus).toBe("ok");
    expect(written[199]).toBe("199#ein Abschnitt mit Text#aaa");
    res.runtime!.releaseUnusedText(res.vm!);
    freeMemory();
    expect(process.memoryUsage().heapUsed - before).toBeLessThan(20_000_000);
  });

  it("does not let a single replace fill the memory", () => {
    const res = run(
      `String s = "a".repeat(100000).replace("a", "b".repeat(10000)); System.out.println(s.length());`,
      TIMED,
    );
    expect(res.trap?.kind).toBe(VmTrapKind.OutOfMemoryError);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, -1])("refuses %s as a time limit", (timeLimitMs) => {
    expect(() => run("while (true) { }", { timeLimitMs, stepBudget: 1_000_000 })).toThrow(RangeError);
  });

  it.each([Number.NaN, -1])("refuses %s as a step limit", (stepBudget) => {
    for (const timeLimitMs of [undefined, 50]) {
      expect(() =>
        run("while (true) { }", { stepBudget, ...(timeLimitMs !== undefined ? { timeLimitMs } : {}) }),
      ).toThrow(RangeError);
    }
  });

  it("looks at the clock after freeing objects, which takes long when memory is nearly full", () => {
    const res = run(`while (true) { new Punkt(); }`, {
      timeLimitMs: 0,
      stepBudget: Number.MAX_SAFE_INTEGER,
      heap: { maxHeapObjects: 50 },
    });
    expect(res.exitStatus).toBe("time_limit");
    expect(res.stepsExecuted).toBeLessThan(2_000);
  });

  it("reports a program that keeps too much text instead of filling the memory", () => {
    const res = run(`String s = "abc"; while (true) { s = s + s; }`, TIMED);
    expect(res.exitStatus).toBe("trap");
    expect(res.trap).toMatchObject({
      kind: VmTrapKind.OutOfMemoryError,
      message: "Das Programm speichert zu viel Text gleichzeitig. Vielleicht enthält es eine Endlosschleife.",
    });
  });
});

describe("split together with the limits of a run", () => {
  it.each([
    ["without a time limit", {}],
    ["with a time limit", TIMED],
  ])("ends a single search that takes too long with its own message, %s", (_name, options) => {
    const res = run(`while (true) { "x".repeat(200000).split(".*?y|x"); }`, options);
    expect(res.exitStatus).toBe("trap");
    expect(res.trap?.kind).toBe(VmTrapKind.UnsupportedOperationException);
    expect(res.trap?.message).toContain("dauert zu lange");
  });

  it("ends many searches that are each allowed when the time is up", () => {
    const res = run(`String s = "x".repeat(2000); while (true) { s.split(".*?y|x"); }`, {
      ...TIMED,
      timeLimitMs: 100,
    });
    expect(res.trap).toBeUndefined();
    expect(res.exitStatus).toBe("time_limit");
  });

  it.each([
    ["one result", `"a,".repeat(6000).split(",");`],
    ["many kept results", `String[][] a = new String[100][]; for (int i = 0; i < 100; i++) { a[i] = "a,".repeat(500).split(","); }`],
  ])("reports a full memory when split creates too many parts: %s", (_name, body) => {
    for (const options of [{}, TIMED]) {
      const res = run(body, { ...options, heap: { maxHeapObjects: 5_000 } });
      expect(res.trap?.kind).toBe(VmTrapKind.OutOfMemoryError);
      expect(res.trap?.message).toMatch(/^Der Speicher ist voll\./);
    }
  });

  it("frees the parts that are no longer used", () => {
    const res = run(
      `int n = 0; for (int i = 0; i < 100; i++) { n += "a,".repeat(1000).split(",").length; } System.out.println(n);`,
      { ...TIMED, heap: { maxHeapObjects: 5_000 } },
    );
    expect(res.trap).toBeUndefined();
    expect(res.stdout).toBe("100000\n");
  });
});

describe("full object memory", () => {
  it.each([
    ["objects", "Punkt last = null; while (true) { Punkt p = new Punkt(); p.next = last; last = p; }"],
    ["arrays", "int[][] a = new int[1000][]; for (int i = 0; i < 1000; i++) { a[i] = new int[100000]; }"],
    ["texts", `String[] a = new String[100000]; int i = 0; while (true) { a[i] = "Eintrag " + i; i++; }`],
  ])("explains in German that the program creates too many %s", (_name, body) => {
    for (const options of [{}, TIMED]) {
      const res = run(body, { ...options, heap: { maxHeapObjects: 5_000 } });
      expect(res.trap?.kind).toBe(VmTrapKind.OutOfMemoryError);
      expect(res.trap?.message).toMatch(/^Der Speicher ist voll\..*Endlosschleife/);
    }
  });

  it("frees unused objects when a new string does not fit", () => {
    const res = run(
      `String s = "";
    for (int i = 0; i < 500; i++) { s = "n" + i; }
    System.out.println(s);`,
      { heap: { maxHeapObjects: 50 } },
    );
    expect(res.exitStatus).toBe("ok");
    expect(res.stdout).toBe("n499\n");
  });

  it("does not lose an input line while freeing memory", () => {
    const lines = Array.from({ length: 300 }, (_, i) => String(i));
    const res = compileAndRunJavaWithStdlib(
      `import java.util.Scanner;
public class Main {
  public static void main(String[] args) {
    Scanner in = new Scanner(System.in);
    int sum = 0;
    while (in.hasNextLine()) { sum = sum + Integer.parseInt(in.nextLine()); }
    System.out.println(sum);
  }
}`,
      { heap: { maxHeapObjects: 40 }, stdinLines: lines },
    );
    expect(res.trap).toBeUndefined();
    expect(res.stdout).toBe("44850\n");
  });
});

describe("numbers as objects and iterators", () => {
  function runWithLibrary(body: string, options: CompileAndRunOptions) {
    const res = compileAndRunJavaWithStdlib(
      `class Forever implements Iterable<Integer>, Iterator<Integer> {
  private int next = 1000;
  public Iterator<Integer> iterator() { return this; }
  public boolean hasNext() { return true; }
  public Integer next() { return next++; }
}
public class Main {
  public static void main(String[] args) {
    ${body}
  }
}`,
      options,
    );
    expect(res.diagnostics).toEqual([]);
    return res;
  }

  it("count every step of an endless iterator", () => {
    const res = runWithLibrary(`for (int i : new Forever()) { }`, { stepBudget: 50_000 });
    expect(res.exitStatus).toBe("step_limit");
    expect(res.stepsExecuted).toBe(50_000);
  });

  it("stop when the time is up", () => {
    const res = runWithLibrary(`long sum = 0; for (Integer i : new Forever()) { sum += i; }`, { ...TIMED, timeLimitMs: 50 });
    expect(res.exitStatus).toBe("time_limit");
  });

  it("stop when the output gets too long", () => {
    const res = runWithLibrary(`for (Integer i : new Forever()) { System.out.println(i); }`, TIMED);
    expect(res.exitStatus).toBe("output_limit");
  });

  it("free numbers nobody uses any more", () => {
    const res = runWithLibrary(
      `Integer last = 0; for (Integer i : new Forever()) { last = i; if (i == 201000) break; } System.out.println(last);`,
      { ...TIMED, heap: { maxHeapObjects: 5_000 } },
    );
    expect(res.exitStatus).toBe("ok");
    expect(res.stdout).toBe("201000\n");
  });

  it("report a list of numbers that does not fit into the memory", () => {
    const res = runWithLibrary(
      `ArrayList<Integer> all = new ArrayList<>(); for (Integer i : new Forever()) { all.add(i); }`,
      { ...TIMED, heap: { maxHeapObjects: 5_000 } },
    );
    expect(res.exitStatus).toBe("trap");
    expect(res.trap?.kind).toBe(VmTrapKind.OutOfMemoryError);
  });
});
