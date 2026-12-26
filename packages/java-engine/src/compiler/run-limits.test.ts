import { describe, expect, it } from "vitest";
import { compileAndRunJavaWithStdlib } from "../stdlib/index.js";
import { VmTrapKind } from "../vm/index.js";
import { compileAndRunJava, type CompileAndRunOptions } from "./index.js";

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
    expect(Date.now() - started).toBeLessThan(5_000);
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

  it("reports a program that keeps too much text instead of filling the memory", () => {
    const res = run(`String s = "abc"; while (true) { s = s + s; }`, TIMED);
    expect(res.exitStatus).toBe("trap");
    expect(res.trap).toMatchObject({
      kind: VmTrapKind.OutOfMemoryError,
      message: "Das Programm speichert zu viel Text gleichzeitig.",
    });
  });
});

describe("full object memory", () => {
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
