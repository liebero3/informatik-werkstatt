import { describe, expect, it } from "vitest";
import { findDeclaredTypes } from "../semantics/index.js";
import { parseJava } from "../syntax/index.js";
import { compileAndRunJavaWithStdlib, getStdlibSources, type CompileAndRunStdlibOptions } from "./index.js";

const ITEM = `class Item implements ComparableContent<Item> {
  int v = 3;
  public boolean isGreater(Item o) { return v > o.v; }
  public boolean isEqual(Item o) { return v == o.v; }
  public boolean isLess(Item o) { return v < o.v; }
}`;
const SERVER = `class Echo extends Server {
  Echo() { super(5000); }
  public void processNewConnection(String ip, int port) { }
  public void processMessage(String ip, int port, String message) { send(ip, port, message + "!"); }
  public void processClosingConnection(String ip, int port) { }
}`;
const CLIENT = `class Caller extends Client {
  Caller() { super("localhost", 5000); }
  public void processMessage(String message) { System.out.print(message); }
}`;

interface Use {
  /** Statements that work with the class. */
  readonly body: string;
  readonly classes?: string;
  /** Statements that name no other class of the library, for a program in which that one is another class. */
  readonly without?: string;
}

/** One program for each class of the library. */
const USES: Readonly<Record<string, Use>> = {
  List: { body: `List<String> x = new List<>(); x.append("a"); x.append("b"); x.toFirst(); x.next(); System.out.print(x.getContent());` },
  Stack: { body: `Stack<String> x = new Stack<>(); x.push("a"); x.push("b"); System.out.print(x.top());` },
  Queue: { body: `Queue<String> x = new Queue<>(); x.enqueue("a"); x.enqueue("b"); System.out.print(x.front());` },
  BinaryTree: { body: `BinaryTree<String> x = new BinaryTree<>("a"); System.out.print(x.getContent());` },
  ComparableContent: { classes: ITEM, body: `System.out.print(new Item().isEqual(new Item()));` },
  BinarySearchTree: {
    classes: ITEM,
    body: `BinarySearchTree<Item> x = new BinarySearchTree<>(); x.insert(new Item()); System.out.print(x.search(new Item()).v);`,
    without: `System.out.print(new BinarySearchTree().isEmpty());`,
  },
  Vertex: { body: `Vertex x = new Vertex("A"); System.out.print(x.getID());` },
  Edge: {
    body: `Edge x = new Edge(new Vertex("A"), new Vertex("B"), 2); System.out.print(x.getWeight() + x.getVertices()[1].getID());`,
    without: `Edge x = null; System.out.print(x == null);`,
  },
  Graph: {
    body: `Graph x = new Graph(); Vertex a = new Vertex("A"); Vertex b = new Vertex("B");
      x.addVertex(a); x.addVertex(b); x.addEdge(new Edge(a, b, 2.5));
      List<Vertex> l = x.getNeighbours(a); l.toFirst(); System.out.print(l.getContent().getID() + x.getEdge(a, b).getWeight());`,
    without: `System.out.print(new Graph().isEmpty());`,
  },
  ArrayList: { body: `ArrayList<String> x = new ArrayList<>(); x.add("a"); System.out.print(x.get(0) + x);` },
  HashMap: { body: `HashMap<String, Integer> x = new HashMap<>(); x.put("a", 1); System.out.print(x.get("a") + " " + x);` },
  StringBuilder: { body: `StringBuilder x = new StringBuilder(); x.append("a").append(1); System.out.print(x.toString());` },
  QueryResult: { body: `QueryResult x = new QueryResult(new String[2][1], new String[1], new String[1]); System.out.print(x.getRowCount());` },
  DatabaseConnector: {
    body: `DatabaseConnector x = new DatabaseConnector("", 0, "", "", ""); QueryResult r = x.getCurrentQueryResult(); System.out.print(r == null);`,
    without: `DatabaseConnector x = new DatabaseConnector("", 0, "", "", ""); System.out.print(x.getErrorMessage());`,
  },
  $OideNetHub: { body: "" },
  Server: { classes: SERVER, body: `System.out.print(new Echo().isOpen());` },
  Client: { classes: CLIENT, body: `System.out.print(new Caller().isConnected());` },
  Turtle: { body: `Turtle x = new Turtle(); x.forward(10); System.out.print("ok");` },
  GridRobot: { body: `GridRobot x = new GridRobot(); System.out.print(x.getX());` },
  GridWorld: { body: `GridRobot x = GridWorld.robot(); System.out.print(x.getX());`, without: `GridWorld.setTile(0, 0, "wall"); System.out.print("ok");` },
  PixelCanvas: { body: `PixelCanvas x = null; System.out.print(x == null);` },
  Plot: { body: `Plot x = null; System.out.print(x == null);` },
  InputStream: { body: `InputStream x = null; System.out.print(x == null);` },
  Scanner: { body: `Scanner x = new Scanner("4 5"); System.out.print(x.nextInt() + x.nextInt());` },
  Assertions: { body: `Assertions.assertEquals(1, 1); System.out.print("ok");` },
  Executable: { classes: "class Code implements Executable { public void execute() { System.out.print(7); } }", body: "new Code().execute();" },
};

/** No name for a class of learners. */
const NEVER_OWN = new Set(["$OideNetHub"]);

const declarationsOf = (source: string) => findDeclaredTypes(parseJava(source, { uri: "x.java", compilationMode: "standard" }).root);

/** The library in a program with `assertThrows`: then no class is missing. */
const LIBRARY = getStdlibSources([{ uri: "ws:///Main.java", source: "class Main { void f() { assertThrows(Error.class, null); } }" }]);
const MODULES = LIBRARY.map(({ source }) => {
  const types = declarationsOf(source);
  return { name: types[0]!.name, source, innerNames: types.filter(({ enclosing }) => enclosing.length > 0).map((type) => type.name) };
});
/** The class as learners can write it: `Collection` and `Map` need methods the workshop does not have. */
const asOwnClass = (source: string): string =>
  source.replace(/^public /, "").replace(/^(class ArrayList<E> implements) Collection</, "$1 Iterable<").replace(/^(class HashMap<K, V>) implements Map<K, V>/, "$1");
/** Modules whose code names the class. */
const usersOf = (name: string) =>
  MODULES.filter((m) => m.name !== name && !NEVER_OWN.has(m.name) && new RegExp(`\\b${name}\\b`).test(m.source)).map((m) => m.name);

const IMPORTS = "import java.io.*;\nimport java.util.*;\nimport org.junit.jupiter.api.*;\nimport org.junit.jupiter.api.function.*;\n";

/** What the program prints, or its messages. */
function run(ownClasses: string, uses: readonly Use[], options: CompileAndRunStdlibOptions = {}): string {
  const classes = [...new Set(uses.flatMap((use) => use.classes ?? []))].join("\n");
  const main = `void main() { ${uses.map((use) => `{ ${use.body} }`).join("\n")} }`;
  const source =
    options.compilationMode === "compact_source"
      ? `${IMPORTS}${ownClasses}\n${classes}\n${main}`
      : `${IMPORTS}${ownClasses}\n${classes}\npublic class Main { public static ${main.replace("main()", "main(String[] args)")} }`;
  const res = compileAndRunJavaWithStdlib([{ uri: "ws:///Main.java", source }], options);
  const errors = res.diagnostics.filter((d) => d.severity === "error").map((d) => `${d.uri} ${d.headline}`);
  return res.compiled && errors.length === 0 && res.exitStatus === "ok" ? res.stdout : `${errors.join("\n")} ${res.trap?.message ?? ""}`;
}

/** A program that names no class but the one it is for. */
const alone = (use: Use): Use => (use.without === undefined ? use : { body: use.without });

// Every program goes through the whole engine: give a busy machine time.
describe("own classes instead of or next to those of the library", { timeout: 60_000 }, () => {
  it("knows a program for every class of the library", () => {
    expect(MODULES.map((m) => m.name).sort()).toEqual(Object.keys(USES).sort());
    expect(MODULES.flatMap((m) => m.innerNames)).toEqual(
      expect.arrayContaining(["ListNode", "StackNode", "QueueNode", "BTNode", "BSTNode", "$MapNode", "$ArrayListIterator"]),
    );
  });

  it("has one file for each class outside of others, so that an own class replaces nothing else", () => {
    for (const { uri, source } of LIBRARY) {
      const names = declarationsOf(source).flatMap(({ name, enclosing }) => (enclosing.length === 0 ? [`${name}.java`] : []));
      expect(names, uri).toEqual([uri.split("/").at(-1)]);
    }
  });

  for (const { name, source, innerNames } of MODULES.filter((m) => !NEVER_OWN.has(m.name))) {
    const use = USES[name]!;
    const users = usersOf(name);
    const copy = asOwnClass(source);

    it(`${name}: a complete copy works like the class of the library`, () => {
      expect(run(copy, [use])).toBe(run("", [use]));
    });

    // `assertThrows` of the library takes no other `Executable`, neither here nor in Java.
    if (users.length > 0 && name !== "Executable") {
      it(`${name}: a complete copy works together with ${users.join(", ")}`, () => {
        for (const user of users) expect(run(copy, [use, USES[user]!]), user).toBe(run("", [use, USES[user]!]));
      });
    }

    it(`${name}: another class of that name works, also next to classes of the library that use ${name}`, () => {
      const other = { body: `System.out.print(new ${name}(41).other());` };
      for (const kind of [`class ${name}`, `class ${name}<A, B, C>`]) {
        const small = `${kind} { int other; ${name}(int other) { this.other = other; } int other() { return other + 1; } }`;
        expect(run(small, [other])).toBe("42");
        for (const user of users) {
          const next = alone(USES[user]!);
          expect(run(small, [other, next]), user).toBe(`42${run("", [next])}`);
        }
      }
    });

    for (const inner of innerNames) {
      const node = `class ${inner} { int v; ${inner}(int v) { this.v = v; } }`;
      const print = { body: `System.out.print(new ${inner}(4).v);` };

      it(`${name}: an own class ${inner} works next to it`, () => {
        for (const user of [name, ...users]) {
          expect(run(node, [print, USES[user]!]), user).toBe(`4${run("", [USES[user]!])}`);
        }
      });

      it(`${name}: another class of that name with an inner class ${inner} works`, () => {
        const own = `class ${name} { private static ${node} ${inner} head = new ${inner}(4); int get() { return head.v; } }`;
        const get = { body: `System.out.print(new ${name}().get());` };
        expect(run(own, [get])).toBe("4");
        for (const user of users) {
          const next = alone(USES[user]!);
          expect(run(own, [get, next]), user).toBe(`4${run("", [next])}`);
        }
      });
    }
  }

  const copyOf = (name: string): string => asOwnClass(MODULES.find((m) => m.name === name)!.source);
  const SMALL = (name: string): string => `class ${name} { int other; }`;

  it("lets several copies work together", () => {
    const together = (names: readonly string[], uses: readonly string[]): void =>
      expect(run(names.map(copyOf).join("\n"), uses.map((name) => USES[name]!))).toBe(run("", uses.map((name) => USES[name]!)));
    together(["List", "Vertex", "Edge"], ["Graph"]);
    together(["Server", "Client"], ["Server", "Client"]);
    together(MODULES.map((m) => m.name).filter((name) => !NEVER_OWN.has(name) && name !== "Executable"), ["Graph", "BinarySearchTree", "HashMap", "Client"]);
  });

  it("replaces only the classes that do not fit", () => {
    const own = `${SMALL("List")} ${SMALL("Vertex")} ${copyOf("ComparableContent")}`;
    const graph = alone(USES["Graph"]!);
    expect(run(own, [graph, USES["BinarySearchTree"]!])).toBe("true3");
    expect(run(`${SMALL("Vertex")} ${copyOf("List")} ${copyOf("Edge")}`, [graph, USES["List"]!])).toBe("trueb");
  });

  it("lets Graph work with an own List that inherits from an ArrayList", () => {
    const list = `class List<T> extends ArrayList<T> {
      int at = -1;
      public boolean hasAccess() { return at >= 0 && at < size(); }
      public void next() { at++; }
      public void toFirst() { at = 0; }
      public void toLast() { at = size() - 1; }
      public T getContent() { return hasAccess() ? get(at) : null; }
      public void setContent(T t) { set(at, t); }
      public void append(T t) { add(t); }
      public void insert(T t) { add(at, t); at++; }
      public void concat(List<T> o) { for (int i = 0; i < o.size(); i++) add(o.get(i)); }
      public void remove() { remove(at); }
    }`;
    expect(run(list, [USES["Graph"]!])).toBe("B2.5");
  });

  it("keeps Assertions and Executable apart", () => {
    const code = "class Code implements Executable { public void execute() { System.out.print(7); } }";
    expect(run("class Assertions { int x = 1; }", [{ classes: code, body: "new Code().execute(); System.out.print(new Assertions().x);" }])).toBe("71");
    const throwing = "class Executable { int x = 1; }";
    const checks = `Assertions.assertThrows(NullPointerException.class, null); Assertions.assertEquals(1, new Executable().x);`;
    expect(run(throwing, [{ body: `${checks} System.out.print("ok");` }])).toBe("ok");
    // JUnit takes no other `Executable`.
    expect(run("interface Executable { void execute(); }", [{ classes: code, body: "Assertions.assertThrows(Error.class, new Code());" }])).toContain(
      "'(Class, Code)' passt nicht zu erwartetem Typ '(Class, org.junit.jupiter.api.function.Executable)'",
    );
  });

  it("checks for the Executable of the library what a generic method gives assertThrows", () => {
    const own = "class Executable { int x = 1; }";
    for (const [value, name] of [["new Executable()", "class Executable"], ['"hello"', "class java.lang.String"]] as const) {
      for (const method of ["assertThrows", "assertThrowsExactly"]) {
        const body = `try { Assertions.${method}(RuntimeException.class, Giver.give(${value})); } catch (ClassCastException e) { System.out.print(e.getMessage()); }`;
        expect(run(own, [{ classes: "class Giver { static <T> T give(Object o) { return (T) o; } }", body }])).toContain(
          `${name} cannot be cast to class org.junit.jupiter.api.function.Executable`,
        );
      }
    }
  });

  it("says that the workshop lacks a variant next to an own class of the same name", () => {
    expect(run("class InputStream { int x = 1; }", [{ body: `Scanner s = new Scanner(System.in, "UTF-8");` }])).toContain("unterstützt 'new Scanner' nicht mit diesen Angaben");
  });

  it("names a class of the library with its package next to an own class of the same name", () => {
    const own = "class ArrayList { int x = 1; }";
    const keys = `HashMap<String, Integer> map = new HashMap<>(); Object keys = map.keys();`;
    const show = (code: string): string => `try { ${code} } catch (RuntimeException e) { System.out.println(e.getMessage()); }`;
    expect(run(own, [{ body: `${keys} ${show("String s = (String) keys;")} ${show("ArrayList l = (ArrayList) keys;")} ${show('String.format("%d", keys);')}` }])).toBe(
      "class java.util.ArrayList cannot be cast to class java.lang.String (java.util.ArrayList and java.lang.String are in module java.base of loader 'bootstrap')\n" +
        "class java.util.ArrayList cannot be cast to class ArrayList (java.util.ArrayList is in module java.base of loader 'bootstrap'; ArrayList is in unnamed module of loader 'app')\n" +
        "d != java.util.ArrayList\n",
    );
    expect(run(own, [{ body: `${keys} ArrayList l = map.keys();` }])).toContain("'java.util.ArrayList<String>' passt nicht zu erwartetem Typ 'ArrayList'");
  });

  it("keeps the interfaces of the library apart from own classes with their names", () => {
    const loops: Use = {
      body: `ArrayList<String> l = new ArrayList<>(); l.add("a"); for (String s : l) { System.out.print(s); }
        HashMap<String, Integer> m = new HashMap<>(); m.put("b", 1); for (String k : m.keySet()) { System.out.print(k); }
        for (int v : m.values()) { System.out.print(v); } for (var e : m.entrySet()) { System.out.print(e.getKey() + e + "c".compareTo("b")); }`,
    };
    const names = ["Comparable", "Iterable", "Iterator", "Collection", "Set", "Map", "Entry"];
    for (const name of [...names, names.join(" { int x = 4; } class ")]) {
      const own = `class ${name} { int x = 4; }`;
      expect(run(own, [loops, { body: `System.out.print(new ${name.split(" ")[0]}().x);` }]), own).toBe("ab1bb=114");
    }
  });

  it("fits the library to a program without a class", () => {
    const options = { compilationMode: "compact_source" } as const;
    expect(run(copyOf("List"), [USES["Graph"]!], options)).toBe("B2.5");
    expect(run(SMALL("List"), [alone(USES["Graph"]!)], options)).toBe("true");
  });

  it("leaves out what nobody needs", () => {
    const filesFor = (source: string) => getStdlibSources([{ uri: "ws:///Main.java", source }]).map((f) => f.uri.split("/").at(-1));
    const own = `${SMALL("List")} ${SMALL("Vertex")}`;
    expect(filesFor(own)).not.toContain("List.java");
    expect(filesFor(own)).not.toContain("Graph.java");
    expect(filesFor(own)).toEqual(expect.arrayContaining(["Stack.java", "Queue.java", "Scanner.java"]));
    // `Edge` needs any `Vertex` and no `List`.
    expect(filesFor(`${own} class Main { Edge e; }`)).toContain("Edge.java");
    expect(filesFor(`${own} class Main { Edge e; }`)).not.toContain("Vertex.java");
    expect(filesFor(`${own} class Main { Edge e; }`)).not.toContain("List.java");
    expect(filesFor(`${own} class Main { Graph g; }`)).toContain("List.java");
    expect(filesFor(`${copyOf("List")} class Main { Graph g; }`)).not.toContain("List.java");
  });
});
