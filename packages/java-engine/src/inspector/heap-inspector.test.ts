import { describe, expect, it } from "vitest";
import { compileAndRunJavaWithStdlib } from "../stdlib/index.js";
import {
  captureHeapSnapshot,
  detectPointerIncidents,
  formatJavaMethodNameDe,
  type HeapSnapshot,
} from "./index.js";

function stepBackIntoMain(
  vm: NonNullable<ReturnType<typeof compileAndRunJavaWithStdlib>["vm"]>,
  artifact: NonNullable<ReturnType<typeof compileAndRunJavaWithStdlib>["artifact"]>,
  readString?: (objId: number) => string | null,
): HeapSnapshot {
  // Step back from $entry halt into the final instructions of main()
  for (let i = 0; i < 8 && vm.executedSteps > 0; i++) {
    const snap = captureHeapSnapshot(vm, artifact, {
      ...(readString !== undefined ? { readString } : {}),
    });
    if (snap.methodName.includes("main")) {
      return snap;
    }
    vm.stepBack();
  }
  return captureHeapSnapshot(vm, artifact, {
    ...(readString !== undefined ? { readString } : {}),
  });
}

describe("@oide/java-engine/inspector — Live-Heap & Zeiger-Unfall-Kamera", () => {
  it("shows char and boolean contents in summaries as they are written in Java", () => {
    const source = `
class Node {
  char content; Node next;
  Node(char c) { content = c; }
}
class Queue { Node head; Node tail; }
class Stack { Node top; }
class Reihe { Node first; Node last; Node current; }
class BNode { boolean content; Object left; Object right; }
class BinaryTree { BNode node; }
class Feld { boolean value; }
class Notiz { char zeichen; }

public class Main {
  public static void main(String[] args) {
    Queue q = new Queue();
    q.head = new Node('A');
    q.head.next = new Node('\\n');
    Stack s = new Stack();
    s.top = q.head;
    Reihe r = new Reihe();
    r.first = q.head;
    r.current = q.head;
    BinaryTree b = new BinaryTree();
    b.node = new BNode();
    b.node.content = true;
    Feld f = new Feld();
    f.value = true;
    Notiz n = new Notiz();
    n.zeichen = 'z';
    Object[] a = { f, n };
  }
}`;
    const res = compileAndRunJavaWithStdlib(source, { debug: true });
    expect(res.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    const snap = stepBackIntoMain(res.vm!, res.artifact!, res.readString);
    const summary = (className: string): string | undefined =>
      snap.objects.find((o) => o.className === className && o.adtSummary !== "[]")?.adtSummary;
    expect(["Queue", "Stack", "Reihe", "BinaryTree", "Object[]"].map(summary)).toEqual([
      "vorn ['A', '\\n'] hinten",
      "oben ['A', '\\n']",
      "[>'A'<, '\\n']",
      "Wurzel: true (1 Knoten)",
      "[Feld(true), Notiz('z')]",
    ]);
  });

  it("names arrays of byte and short by their type", () => {
    const res = compileAndRunJavaWithStdlib(
      `public class Main {
         public static void main(String[] args) {
           byte[] b = { 1, -128 };
           short[] s = { 300 };
           int[] i = { 7 };
           while (true) { }
         }
       }`,
      { stepBudget: 2_000 },
    );
    const snapshot = captureHeapSnapshot(res.vm!, res.artifact!, { readString: res.readString! });
    const names = snapshot.objects.map((o) => o.className);
    expect(names).toEqual(expect.arrayContaining(["byte[]", "short[]", "int[]"]));
  });

  it.each(["byte", "short", "int", "long", "double", "char", "boolean"])("shows every %s with its type", (type) => {
    const value = type === "boolean" ? "true" : "7";
    const res = compileAndRunJavaWithStdlib(
      `public class Main {
         ${type} feld = ${value};
         public static void main(String[] args) {
           ${type} lokal = ${value}; ${type}[] reihe = { ${value} }; Main objekt = new Main();
           while (true) { }
         }
       }`,
      { stepBudget: 2_000 },
    );
    const snapshot = captureHeapSnapshot(res.vm!, res.artifact!, { readString: res.readString! });
    const shown = { kind: "prim", type };
    expect(snapshot.stackFrames.flatMap((f) => f.locals).find((v) => v.name === "lokal")?.value).toMatchObject(shown);
    expect(snapshot.objects.find((o) => o.className === "Main")?.fields[0]?.value).toMatchObject(shown);
    expect(snapshot.objects.find((o) => o.className === `${type}[]`)?.elements?.[0]).toMatchObject(shown);
  });

  it("shows text and cause of an exception, but not what the library keeps for itself", () => {
    const res = compileAndRunJavaWithStdlib(
      `class KontoException extends Exception {
         int betrag = 3;
         KontoException(String text, Throwable grund) { super(text, grund); }
       }
       public class Main {
         public static void main(String[] args) {
           Exception e = new KontoException("leer", new RuntimeException());
           while (true) { }
         }
       }`,
      { stepBudget: 2_000 },
    );
    const snapshot = captureHeapSnapshot(res.vm!, res.artifact!, { readString: res.readString! });
    const fields = (className: string) =>
      snapshot.objects.find((o) => o.className === className)?.fields.map((f) => f.name);
    expect(fields("KontoException")).toEqual(["message", "cause", "betrag"]);
    expect(fields("RuntimeException")).toEqual(["message", "cause"]);
  });

  it("shows numbers as objects with their value and what they are", () => {
    const res = compileAndRunJavaWithStdlib(
      `public class Main {
         public static void main(String[] args) {
           Integer a = 127, b = 127, c = 128, d = 128;
           Double half = 0.5;
           ArrayList<Integer> list = new ArrayList<>();
           for (int i = 1; i <= 3; i++) list.add(i);
           HashMap<String, Integer> ages = new HashMap<>();
           ages.put("Ada", 36);
           for (Integer x : list) { while (true) { } }
         }
       }`,
      { stepBudget: 5_000 },
    );
    expect(res.exitStatus).toBe("step_limit");
    const snapshot = captureHeapSnapshot(res.vm!, res.artifact!, { readString: res.readString! });
    const variable = (name: string) => {
      const value = snapshot.stackFrames.flatMap((f) => f.locals).find((v) => v.name === name)?.value;
      return value?.kind === "ref" ? value : null;
    };
    expect(variable("a")?.wrapped).toEqual({ className: "Integer", text: "127" });
    expect(variable("half")?.wrapped).toEqual({ className: "Double", text: "0.5" });
    // Why `a == b`, but not `c == d`.
    expect(variable("a")?.objId).toBe(variable("b")?.objId);
    expect(variable("c")?.objId).not.toBe(variable("d")?.objId);
    expect(snapshot.objects.map((o) => o.adtSummary ?? "").filter((text) => text.startsWith("[1, 2, 3"))).toHaveLength(1);
    // Neither the iterator of the loop nor what the library counts for itself.
    expect(snapshot.objects.filter((o) => /Iterator|\$/.test(o.className))).toEqual([]);
    expect(snapshot.objects.flatMap((o) => o.fields.map((f) => f.name)).filter((n) => n.includes("$"))).toEqual([]);
  });

  it("shows exceptions from Java under their full name next to a class of the program with that name", () => {
    const res = compileAndRunJavaWithStdlib(
      `class Exception { }
       public class Main {
         public static void main(String[] args) {
           java.lang.Exception e = new java.lang.Exception("hi");
           Object[] all = { e, new Exception() };
           while (true) { }
         }
       }`,
      { stepBudget: 2_000 },
    );
    const snapshot = captureHeapSnapshot(res.vm!, res.artifact!, { readString: res.readString! });
    expect(snapshot.objects.map((o) => o.className)).toEqual(expect.arrayContaining(["java.lang.Exception", "Exception"]));
    expect(snapshot.objects.find((o) => o.elements !== undefined && o.elements.length === 2)?.adtSummary).toMatch(
      /^\[java\.lang\.Exception\(hi\), Exception/,
    );
    expect(JSON.stringify(snapshot)).not.toContain("$Java$");
    expect(formatJavaMethodNameDe("$Java$Exception.<init>($Java$Throwable)")).toBe("java.lang.Exception (Konstruktor)");
    expect(formatJavaMethodNameDe("$Java$Throwable.getCause()")).toBe("java.lang.Throwable.getCause");
  });

  it("recognizes NRW Queue<String>, List<String> (with current), and BinarySearchTree summaries", () => {
    const source = `
class Item implements ComparableContent<Item> {
  int key;
  Item(int key) { this.key = key; }
  public boolean isGreater(Item o) { return this.key > o.key; }
  public boolean isEqual(Item o) { return this.key == o.key; }
  public boolean isLess(Item o) { return this.key < o.key; }
}

public class Main {
  public static void main(String[] args) {
    Queue<String> q = new Queue<>();
    q.enqueue("Jan");
    q.enqueue("Kim");
    q.enqueue("Lea");

    List<String> list = new List<>();
    list.append("A");
    list.append("B");
    list.append("C");
    list.toFirst();
    list.next();

    List<String> noAccess = new List<>();
    noAccess.append("X");

    BinarySearchTree<Item> bst = new BinarySearchTree<>();
    bst.insert(new Item(50));
    bst.insert(new Item(20));
    bst.insert(new Item(80));
  }
}`;
    const res = compileAndRunJavaWithStdlib(source, { debug: true });
    expect(res.compiled).toBe(true);
    expect(res.exitStatus).toBe("ok");
    expect(res.vm).toBeDefined();
    expect(res.artifact).toBeDefined();

    const snap = stepBackIntoMain(res.vm!, res.artifact!, res.readString);

    // Must be 100% JSON-serializable
    const json = JSON.stringify(snap);
    expect(json.length).toBeGreaterThan(50);

    const queueObj = snap.objects.find((o) => o.kind === "nrw_queue");
    expect(queueObj?.adtSummary).toBe("vorn [Jan, Kim, Lea] hinten");

    const listObjs = snap.objects.filter((o) => o.kind === "nrw_list");
    expect(listObjs.some((l) => l.adtSummary === "[A, >B<, C]")).toBe(true);
    expect(listObjs.some((l) => l.adtSummary === "[X] (current → null)")).toBe(true);

    const bstObj = snap.objects.find((o) => o.kind === "nrw_binary_tree" && o.adtSummary?.includes("3 Knoten"));
    expect(bstObj).toBeDefined();
    expect(bstObj?.adtSummary).toContain("Item(50)");
  });

  it("detects ORPHANED_SUBCHAIN when a linked node chain is detached", () => {
    const source = `
class Node {
  String val;
  Node next;
  Node(String val) { this.val = val; this.next = null; }
}

public class Main {
  public static void main(String[] args) {
    Node head = new Node("A");
    head.next = new Node("B");
    head.next.next = new Node("C");
    // Detach B -> C subchain:
    head.next = null;
  }
}`;
    const res = compileAndRunJavaWithStdlib(source, { debug: true });
    expect(res.exitStatus).toBe("ok");
    const vm = res.vm!;
    const artifact = res.artifact!;

    // Capture final state in main (after `head.next = null`)
    const afterDetach = stepBackIntoMain(vm, artifact, res.readString);

    // Rewind a few steps to before `head.next = null` so B and C are reachable
    let beforeDetach: HeapSnapshot | null = null;
    for (let i = 0; i < 40 && vm.executedSteps > 0; i++) {
      vm.stepBack();
      const s = captureHeapSnapshot(vm, artifact, {
        ...(res.readString !== undefined ? { readString: res.readString } : {}),
      });
      const reachableNodes = s.objects.filter((o) => o.className === "Node" && o.reachable);
      if (reachableNodes.length === 3) {
        beforeDetach = s;
        break;
      }
    }
    expect(beforeDetach).not.toBeNull();

    const incidents = detectPointerIncidents(beforeDetach, afterDetach);
    const orphan = incidents.find((i) => i.kind === "ORPHANED_SUBCHAIN");
    expect(orphan).toBeDefined();
    expect(orphan!.affectedObjectIds.length).toBeGreaterThanOrEqual(2);
  });

  it("detects CYCLE_DETECTED on a circular linked node chain (`a.next = b; b.next = a;`)", () => {
    const source = `
class Node {
  String val;
  Node next;
  Node(String val) { this.val = val; }
}

public class Main {
  public static void main(String[] args) {
    Node a = new Node("A");
    Node b = new Node("B");
    a.next = b;
    b.next = a;
  }
}`;
    const res = compileAndRunJavaWithStdlib(source, { debug: true });
    expect(res.exitStatus).toBe("ok");

    const snap = stepBackIntoMain(res.vm!, res.artifact!, res.readString);
    const incidents = detectPointerIncidents(null, snap);
    const cycle = incidents.find((i) => i.kind === "CYCLE_DETECTED");
    expect(cycle).toBeDefined();
    expect(cycle!.affectedObjectIds.length).toBeGreaterThanOrEqual(2);
    expect(cycle!.affectedEdges?.length).toBeGreaterThanOrEqual(1);
  });

  it("detects DANGLING_TAIL_OR_HEAD when `head == null` while `tail != null`", () => {
    const source = `
class MyNode {
  String content;
  MyNode nextNode;
  MyNode(String c) { this.content = c; }
}

class BrokenQueue {
  MyNode head;
  MyNode tail;
}

public class Main {
  public static void main(String[] args) {
    BrokenQueue q = new BrokenQueue();
    MyNode n = new MyNode("only");
    q.head = n;
    q.tail = n;
    // Bug: forgot to set q.tail = null!
    q.head = null;
  }
}`;
    const res = compileAndRunJavaWithStdlib(source, { debug: true });
    expect(res.exitStatus).toBe("ok");

    const snap = stepBackIntoMain(res.vm!, res.artifact!, res.readString);
    const incidents = detectPointerIncidents(null, snap);
    const dangling = incidents.find((i) => i.kind === "DANGLING_TAIL_OR_HEAD");
    expect(dangling).toBeDefined();
    expect(dangling!.titleDe).toContain("head");
    expect(dangling!.titleDe).toContain("tail");
  });

  it("detects ALIASING_MUTATION when two variables share a Queue and one mutates it", () => {
    const source = `
public class Main {
  public static void main(String[] args) {
    Queue<String> q1 = new Queue<>();
    Queue<String> q2 = q1;
    q1.enqueue("Jan");
    q2.enqueue("Kim");
  }
}`;
    const res = compileAndRunJavaWithStdlib(source, { debug: true });
    expect(res.exitStatus).toBe("ok");
    const vm = res.vm!;
    const artifact = res.artifact!;

    const afterSecondEnqueue = stepBackIntoMain(vm, artifact, res.readString);

    // Rewind until q1 has only ["Jan"]
    let afterFirstEnqueue: HeapSnapshot | null = null;
    for (let i = 0; i < 400 && vm.executedSteps > 0; i++) {
      vm.stepBack();
      const s = captureHeapSnapshot(vm, artifact, {
        ...(res.readString !== undefined ? { readString: res.readString } : {}),
      });
      const q = s.objects.find((o) => o.kind === "nrw_queue");
      if (q?.adtSummary === "vorn [Jan] hinten" && s.methodName.includes("main")) {
        afterFirstEnqueue = s;
        break;
      }
    }
    expect(afterFirstEnqueue).not.toBeNull();

    const incidents = detectPointerIncidents(afterFirstEnqueue, afterSecondEnqueue);
    const alias = incidents.find((i) => i.kind === "ALIASING_MUTATION");
    expect(alias).toBeDefined();
    expect(alias!.aliasLabels).toContain("q1");
    expect(alias!.aliasLabels).toContain("q2");
  });

  it("detects NULL_DEREF_IMMINENT and recovers pre-crash snapshot via `stepBack()`", () => {
    const source = `
class Box {
  int value;
}

public class Main {
  public static void main(String[] args) {
    Box valid = new Box();
    valid.value = 42;
    Box empty = null;
    int crash = empty.value;
  }
}`;
    const res = compileAndRunJavaWithStdlib(source, { debug: true });
    expect(res.exitStatus).toBe("trap");
    expect(res.trap?.kind).toBe("NullPointerException");

    const vm = res.vm!;
    const artifact = res.artifact!;
    const crashSnap = captureHeapSnapshot(vm, artifact, {
      ...(res.readString !== undefined ? { readString: res.readString } : {}),
    });
    const crashIncidents = detectPointerIncidents(null, crashSnap, {
      runtimeError: `${res.trap!.kind}: ${res.trap!.message}`,
    });
    const nullDeref = crashIncidents.find((i) => i.kind === "NULL_DEREF_IMMINENT");
    expect(nullDeref).toBeDefined();
    expect(nullDeref!.canStepBack).toBe(true);

    // Rewind 1 step and verify VM is no longer trapped and `valid` object is intact!
    const crashStep = vm.executedSteps;
    vm.stepBack();
    expect(vm.executedSteps).toBe(crashStep - 1);
    expect(vm.trap).toBeNull();

    const rewoundSnap = captureHeapSnapshot(vm, artifact, {
      ...(res.readString !== undefined ? { readString: res.readString } : {}),
    });
    const validBox = rewoundSnap.objects.find((o) => o.className === "Box");
    expect(validBox).toBeDefined();
    expect(validBox?.fields.find((f) => f.name === "value")?.value).toEqual({
      kind: "prim",
      type: "int",
      value: 42,
    });
  });

  it("detects ARRAY_OOB incident on out-of-bounds array access", () => {
    const source = `
public class Main {
  public static void main(String[] args) {
    int[] arr = new int[3];
    arr[0] = 10;
    arr[1] = 20;
    int bad = arr[5];
  }
}`;
    const res = compileAndRunJavaWithStdlib(source, { debug: true });
    expect(res.exitStatus).toBe("trap");
    expect(res.trap?.kind).toBe("ArrayIndexOutOfBoundsException");

    const snap = captureHeapSnapshot(res.vm!, res.artifact!, {
      ...(res.readString !== undefined ? { readString: res.readString } : {}),
    });
    const arrObj = snap.objects.find((o) => o.kind === "array_1d" && o.className === "int[]");
    expect(arrObj?.adtSummary).toBe("[10, 20, 0]");

    const incidents = detectPointerIncidents(null, snap, {
      runtimeError: `${res.trap!.kind}: ${res.trap!.message}`,
    });
    expect(incidents.some((i) => i.kind === "ARRAY_OOB")).toBe(true);
  });

  it("emits ZERO ALIASING_MUTATION false positives for a single unaliased Queue across every debug step", () => {
    const source = `
public class Main {
  public static void main(String[] args) {
    Queue<String> q = new Queue<>();
    q.enqueue("A");
    q.enqueue("B");
    q.dequeue();
  }
}`;
    const res = compileAndRunJavaWithStdlib(source, { debug: true });
    expect(res.exitStatus).toBe("ok");
    const vm = res.vm!;
    const artifact = res.artifact!;

    // Rewind all the way to step 0, then step forward instruction by instruction
    while (vm.executedSteps > 0) {
      vm.stepBack();
    }

    let prev: HeapSnapshot | null = null;
    let stepsChecked = 0;
    while (!vm.isHalted && stepsChecked < 2000) {
      const curr = captureHeapSnapshot(vm, artifact, {
        ...(res.readString !== undefined ? { readString: res.readString } : {}),
      });
      const incs = detectPointerIncidents(prev, curr);
      expect(incs.filter((i) => i.kind === "ALIASING_MUTATION")).toEqual([]);
      prev = curr;
      vm.stepForward();
      stepsChecked++;
    }
    expect(stepsChecked).toBeGreaterThan(20);
  });

  it("emits ZERO spurious forward mutation incidents when comparing futureSnap -> earlierSnap on stepBack()", () => {
    const source = `
public class Main {
  public static void main(String[] args) {
    Queue<String> a = new Queue<>();
    Queue<String> b = a;
    a.enqueue("X");
    a.enqueue("Y");
  }
}`;
    const res = compileAndRunJavaWithStdlib(source, { debug: true });
    expect(res.exitStatus).toBe("ok");
    const vm = res.vm!;
    const artifact = res.artifact!;

    const futureSnap = stepBackIntoMain(vm, artifact, res.readString);
    let earlierSnap: HeapSnapshot | null = null;
    for (let i = 0; i < 400 && vm.executedSteps > 0; i++) {
      vm.stepBack();
      const s = captureHeapSnapshot(vm, artifact, {
        ...(res.readString !== undefined ? { readString: res.readString } : {}),
      });
      const q = s.objects.find((o) => o.kind === "nrw_queue");
      if (q?.adtSummary === "vorn [X] hinten" && s.methodName.includes("main")) {
        earlierSnap = s;
        break;
      }
    }
    expect(earlierSnap).not.toBeNull();

    // Forward comparison detects ALIASING_MUTATION
    const forwardIncidents = detectPointerIncidents(earlierSnap, futureSnap);
    expect(forwardIncidents.some((i) => i.kind === "ALIASING_MUTATION")).toBe(true);

    // Backward comparison (stepBack: futureSnap -> earlierSnap) must emit ZERO forward mutation incidents!
    const backwardIncidents = detectPointerIncidents(futureSnap, earlierSnap!);
    expect(
      backwardIncidents.filter(
        (i) => i.kind === "ALIASING_MUTATION" || i.kind === "ORPHANED_SUBCHAIN",
      ),
    ).toEqual([]);
  });

  it("bounds-checks RegisterVm.getLocalRegisterValues for out-of-range depths (-1 and 5)", () => {
    const source = `
public class Main {
  public static void main(String[] args) {
    int x = 1;
  }
}`;
    const res = compileAndRunJavaWithStdlib(source, { debug: true });
    expect(res.exitStatus).toBe("ok");
    const vm = res.vm!;

    expect(vm.currentCallDepth).toBe(0);
    expect(vm.getLocalRegisterValues(-1)).toEqual([]);
    expect(vm.getLocalRegisterValues(5)).toEqual([]);
    expect(vm.getLocalRegisterValues(1.5)).toEqual([]);
  });

  it("draws a function only where something visible refers to it", () => {
    const source = `
class Knopf {
  Runnable aktion;
  Knopf(Runnable aktion) { this.aktion = aktion; }
}
public class Main {
  static java.util.function.IntSupplier fest = () -> 1;
  public static void main(String[] args) {
    int[] zaehler = {0};
    Knopf k = new Knopf(() -> zaehler[0]++);
    new java.util.ArrayList<String>().forEach(s -> { });
    k.aktion.run();
  }
}`;
    const res = compileAndRunJavaWithStdlib(source, { debug: true });
    expect(res.exitStatus).toBe("ok");
    const snap = stepBackIntoMain(res.vm!, res.artifact!, res.readString);
    const functions = snap.objects.filter((o) => o.kind === "function");
    expect(functions.map((o) => [o.className, o.fields.map((f) => f.name)])).toEqual([
      ["Funktion (Zeile 7)", []],
      ["Funktion (Zeile 10)", ["zaehler"]],
    ]);
    expect(snap.objects.map((o) => o.className).join(" ")).not.toContain("$");
    expect(detectPointerIncidents(null, snap)).toEqual([]);
  });
});
