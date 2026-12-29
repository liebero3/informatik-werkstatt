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

describe("calls where the workshop cannot tell which method Java takes", () => {
  // Java 25 takes the generic method for some of them and the one with `Object` for the others.
  const run = (call: string) =>
    compileAndRunJavaWithStdlib(`import java.util.*; import java.util.function.*;
      public class Main {
        static class Animal { }
        static class Dog extends Animal { }
        static class Cat extends Animal { }
        static <T> ArrayList<? extends T> view(ArrayList<T> l) { return l; }
        static <T> ArrayList<? extends T> wrap(T t) { return listOf(t); }
        static <T> ArrayList<T> listOf(T t) { ArrayList<T> l = new ArrayList<>(); l.add(t); return l; }
        static <T> T same(T t) { return t; }
        static <T> T pick(T a, T b) { return a; }
        static <T> T first(ArrayList<T> l) { return l.get(0); }
        static <T> T call(Supplier<T> s) { return s.get(); }
        static <T extends Comparable<T>> T least() { return null; }
        static <T extends Comparable<String>> T next() { return null; }
        static <T extends Dog> T noDog() { return null; }
        static <A, B> B apply(A a, Function<A, B> f) { return f.apply(a); }
        static <T> String pair(ArrayList<T> a, ArrayList<T> b) { return "generic"; }
        static String pair(Object a, Object b) { return "object"; }
        static <T> String put(ArrayList<T> l, T t) { return "generic"; }
        static String put(Object l, Object t) { return "object"; }
        static <T extends Animal> String animal(T t) { return "generic"; }
        static String animal(Object t) { return "object"; }
        static <T> String fill(ArrayList<? super T> l) { return "generic"; }
        static String fill(Object l) { return "object"; }
        static <T> String order(Comparable<T> c) { return "generic"; }
        static String order(Object c) { return "object"; }
        static String words(Comparable<String> c) { return "generic"; }
        static String words(Object c) { return "object"; }
        static <T extends Comparable<T>> String sorted(T t) { return "generic"; }
        static String sorted(Object t) { return "object"; }
        static String list(ArrayList<Integer> l) { return "generic"; }
        static String list(Object l) { return "object"; }
        public static void main(String[] args) {
          Dog dog = new Dog();
          ArrayList<Dog> dogs = listOf(dog);
          ArrayList<?>[] lists = { dogs };
          System.out.println(${call});
        }
      }`);

  it.each([
    "pair(view(dogs), dogs)",
    "pair(dogs, view(dogs))",
    "put(same(view(dogs)), dog)",
    "put(same(wrap(dog)), dog)",
    "put(call(() -> view(dogs)), dog)",
    "put(pick(view(dogs), dogs), dog)",
    "put(args.length == 0 ? view(dogs) : dogs, dog)",
    "put(view(apply(1, n -> dogs)), dog)",
    "animal(first(view(apply(1, n -> dogs))))",
    "animal(first(view(apply(dog, Main::listOf))))",
    "fill(pick(listOf(args.length == 0 ? dog : new Cat()), dogs))",
    "order(least())",
    "order(same(least()))",
    "words(call(() -> least()))",
    "words(args.length == 0 ? least() : null)",
    "sorted(noDog())",
    "animal(same(next()))",
  ])("%s", (call) => {
    const res = run(call);
    expect(res.diagnostics.map((d) => d.headline)).toEqual([expect.stringMatching(/^Nicht eindeutig: /)]);
    expect(res.stdout).toBe("");
  });

  // Checked against OpenJDK 25.
  it.each([
    ["pair(view(dogs), view(dogs))", "object"],
    ["pair(dogs, dogs)", "generic"],
    ["put(view(view(dogs)), dog)", "object"],
    ["put(Main.<Dog>view(dogs), dog)", "object"],
    ["put((ArrayList<? extends Dog>) same(view(dogs)), dog)", "object"],
    ["put(listOf(dog), dog)", "generic"],
    ["animal(first(view(dogs)))", "generic"],
    ["animal(first(same(view(dogs))))", "generic"],
    ["fill(view(dogs))", "generic"],
    ["fill(call(() -> lists[0]))", "object"],
    ["order(same(5))", "generic"],
    ["list(least())", "generic"],
    ["list(same(next()))", "generic"],
    ["animal(noDog())", "generic"],
  ])("%s takes the %s one", (call, method) => {
    expect(run(call)).toMatchObject({ diagnostics: [], stdout: `${method}\n` });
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
