import { describe, expect, it } from "vitest";
import { findTrapLocation } from "../bytecode/index.js";
import { compileAndRunJavaWithStdlib } from "../stdlib/index.js";
import type { CompileAndRunOptions } from "./run.js";

// What programs with lambda expressions print is compared with real Java in
// `oracle-differential.test.ts`. This file covers what the workshop adds to it.

function runBody(body: string, options: CompileAndRunOptions = {}) {
  const res = compileAndRunJavaWithStdlib(
    `import java.util.*; import java.util.function.*;
public class Main {
  static Runnable again;
  static int calls = 0;
  public static void main(String[] args) {
${body}
  }
}
`,
    options,
  );
  expect(res.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  return res;
}

const LIST = "ArrayList<Integer> list = new ArrayList<>(); for (int i = 0; i < 40; i++) list.add(i * 7 % 40);\n";

describe("the limits of the workshop also hold inside functions", () => {
  it.each([
    ["Runnable", "Runnable r = () -> { while (true) { } }; r.run();"],
    ["forEach", `${LIST}list.forEach(x -> { while (true) calls++; });`],
    ["removeIf", `${LIST}list.removeIf(x -> { while (true) calls++; });`],
    ["sort", `${LIST}list.sort((a, b) -> { while (true) calls++; });`],
    ["a key of a comparator", `${LIST}list.sort(Comparator.comparing(x -> { while (true) calls++; }));`],
    ["merge", 'HashMap<String, Integer> m = new HashMap<>(); m.put("a", 1); m.merge("a", 1, (a, b) -> { while (true) calls++; });'],
    ["sorting again and again", `${LIST}while (true) list.sort((a, b) -> 0);`],
  ])("%s", (_name, body) => {
    const steps = runBody(body, { stepBudget: 50_000 });
    expect(steps.exitStatus).toBe("step_limit");
    expect(steps.stepsExecuted).toBe(50_000);
    expect(runBody(body, { stepBudget: Number.MAX_SAFE_INTEGER, timeLimitMs: 100 }).exitStatus).toBe("time_limit");
  });

  it("ends endless recursion through a field with a StackOverflowError", () => {
    expect(runBody("again = () -> again.run();\nagain.run();").trap?.kind).toBe("StackOverflowError");
  });
});

describe("errors inside functions", () => {
  it("name the line inside the lambda expression", () => {
    const res = runBody(`${LIST}\nlist.forEach(x ->\n  System.out.print(1 / x));`);
    expect(res.trap?.kind).toBe("ArithmeticException");
    expect(findTrapLocation(res.artifact!.lineTable, res.trap!, res.vm!.getCallStackSnapshot())?.line).toBe(9);
  });

  it("show the lambda expression in the stack trace as Java does", () => {
    const res = runBody('Runnable r = () -> {\n  throw new IllegalStateException("x");\n};\ntry { r.run(); } catch (RuntimeException e) { e.printStackTrace(); }');
    // Checked against OpenJDK 25.
    expect(res.stderr).toBe(
      "java.lang.IllegalStateException: x\n\tat Main.lambda$main$0(Main.java:7)\n\tat Main.main(Main.java:9)\n",
    );
  });
});

it("steps back through callbacks to the start", () => {
  const res = runBody(`${LIST}list.sort((a, b) -> b - a);\nlist.removeIf(x -> x > 3);\nlist.forEach(x -> calls += x);\nSystem.out.println(list + " " + calls);`, {
    debug: true,
    deltaRingCapacity: 1 << 18,
  });
  expect(res.stdout).toBe("[3, 2, 1, 0] 6\n");
  const vm = res.vm!;
  const steps = vm.executedSteps;
  while (vm.stepBack()) { /* back to the start */ }
  expect(vm.executedSteps).toBe(0);
  while (!vm.isHalted) vm.stepForward();
  expect(vm.executedSteps).toBe(steps);
});
