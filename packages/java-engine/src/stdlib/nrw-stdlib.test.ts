import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ORACLE_TIMEOUT_MS,
  isJavaOracleAvailable,
  resolveLocalJdk,
  WarmJavaOracle,
  type OracleSourceFile,
} from "../../../../tools/java-oracle/oracle-client.js";
import { compileAndRunJava } from "../compiler/index.js";
import { compileAndRunJavaWithStdlib, detectJavaCompilationMode } from "./index.js";
import { getNrwStdlibSources, NRW_STDLIB_MODULES } from "./nrw-sources.js";

interface NrwOracleCase {
  readonly name: string;
  readonly mainSource: string;
}

const NRW_CASES: readonly NrwOracleCase[] = [
  {
    name: "List<String> + raw List: append, insert, toFirst, toLast, next, setContent, remove, concat",
    mainSource: `
      public class Main {
        static String dump(List<String> list) {
          String out = "[";
          list.toFirst();
          boolean first = true;
          while (list.hasAccess()) {
            if (!first) out += ",";
            out += list.getContent();
            first = false;
            list.next();
          }
          return out + "]";
        }

        public static void main(String[] args) {
          List<String> a = new List<String>();
          System.out.println(a.isEmpty() + " " + a.hasAccess() + " " + a.getContent());
          a.append("B");
          a.append("D");
          a.toFirst();
          a.insert("A");
          a.next();
          a.insert("C");
          System.out.println(dump(a));

          a.toFirst();
          a.next();
          a.setContent("B2");
          System.out.println(dump(a));

          a.toLast();
          System.out.println("last=" + a.getContent());
          a.remove();
          System.out.println("afterRemoveLast=" + dump(a) + " hasAccess=" + a.hasAccess());

          a.toFirst();
          a.remove();
          System.out.println("afterRemoveFirst=" + dump(a) + " cur=" + a.getContent());

          List<String> b = new List<>();
          b.append("X");
          b.append("Y");
          a.concat(b);
          System.out.println("concat=" + dump(a) + " bEmpty=" + b.isEmpty());

          // Raw List compatibility
          List raw = new List();
          raw.insert("first-raw");
          raw.toFirst();
          System.out.println("raw=" + raw.getContent());
        }
      }
    `,
  },
  {
    name: "Stack<String> & Queue<String>: LIFO and FIFO invariants + null safety",
    mainSource: `
      public class Main {
        public static void main(String[] args) {
          Stack<String> st = new Stack<String>();
          System.out.println("stEmpty=" + st.isEmpty() + " top=" + st.top());
          st.push("eins");
          st.push("zwei");
          st.push(null);
          st.push("drei");
          while (!st.isEmpty()) {
            System.out.println("pop=" + st.top());
            st.pop();
          }
          System.out.println("stDone=" + st.isEmpty());

          Queue<String> q = new Queue<>();
          System.out.println("qEmpty=" + q.isEmpty() + " front=" + q.front());
          q.enqueue("alpha");
          q.enqueue("beta");
          q.enqueue(null);
          q.enqueue("gamma");
          while (!q.isEmpty()) {
            System.out.println("deq=" + q.front());
            q.dequeue();
          }
          System.out.println("qDone=" + q.isEmpty());
        }
      }
    `,
  },
  {
    name: "BinaryTree<String>: constructors, setContent, left/right subtrees & traversals",
    mainSource: `
      public class Main {
        static String inorder(BinaryTree<String> t) {
          if (t == null || t.isEmpty()) return "";
          return inorder(t.getLeftTree()) + t.getContent() + " " + inorder(t.getRightTree());
        }

        static String preorder(BinaryTree<String> t) {
          if (t == null || t.isEmpty()) return "";
          return t.getContent() + " " + preorder(t.getLeftTree()) + preorder(t.getRightTree());
        }

        public static void main(String[] args) {
          BinaryTree<String> empty = new BinaryTree<String>();
          System.out.println("empty=" + empty.isEmpty() + " c=" + empty.getContent());

          BinaryTree<String> left = new BinaryTree<String>("L");
          BinaryTree<String> right = new BinaryTree<String>("R");
          BinaryTree<String> root = new BinaryTree<String>("Root", left, right);
          left.setLeftTree(new BinaryTree<String>("LL"));
          left.setRightTree(new BinaryTree<String>("LR"));
          right.setContent("R2");

          System.out.println("in=" + inorder(root).trim());
          System.out.println("pre=" + preorder(root).trim());
        }
      }
    `,
  },
  {
    name: "BinarySearchTree<Patient> + ComparableContent<Patient>: insert, search, remove (leaf, 1-child, 2-child root)",
    mainSource: `
      class Patient implements ComparableContent<Patient> {
        int id;
        String name;

        Patient(int id, String name) {
          this.id = id;
          this.name = name;
        }

        public boolean isGreater(Patient pContent) {
          return this.id > pContent.id;
        }

        public boolean isEqual(Patient pContent) {
          return this.id == pContent.id;
        }

        public boolean isLess(Patient pContent) {
          return this.id < pContent.id;
        }
      }

      public class Main {
        static String inorder(BinarySearchTree<Patient> tree) {
          if (tree == null || tree.isEmpty()) return "";
          Patient p = tree.getContent();
          return inorder(tree.getLeftTree())
            + p.id + ":" + p.name + " "
            + inorder(tree.getRightTree());
        }

        public static void main(String[] args) {
          BinarySearchTree<Patient> bst = new BinarySearchTree<Patient>();
          System.out.println("empty=" + bst.isEmpty());

          bst.insert(new Patient(50, "Anna"));
          bst.insert(new Patient(30, "Ben"));
          bst.insert(new Patient(70, "Clara"));
          bst.insert(new Patient(20, "David"));
          bst.insert(new Patient(40, "Eva"));
          bst.insert(new Patient(60, "Finn"));
          bst.insert(new Patient(80, "Greta"));
          bst.insert(new Patient(50, "DuplicateIgnored"));

          System.out.println("all=" + inorder(bst).trim());

          Patient found = bst.search(new Patient(40, ""));
          System.out.println("found40=" + (found != null ? found.name : "null"));
          Patient missing = bst.search(new Patient(99, ""));
          System.out.println("missing99=" + (missing != null ? missing.name : "null"));

          // Remove leaf (20)
          bst.remove(new Patient(20, ""));
          System.out.println("no20=" + inorder(bst).trim());

          // Remove 1-child node (30 -> only 40 left)
          bst.remove(new Patient(30, ""));
          System.out.println("no30=" + inorder(bst).trim());

          // Remove 2-child root (50)
          bst.remove(new Patient(50, ""));
          System.out.println("no50=" + inorder(bst).trim());
        }
      }
    `,
  },
  {
    name: "Graph, Vertex, Edge: full API + BFS (Queue) & DFS (Stack) traversal",
    mainSource: `
      public class Main {
        static String bfs(Graph g, Vertex start) {
          g.setAllVertexMarks(false);
          Queue<Vertex> q = new Queue<Vertex>();
          start.setMark(true);
          q.enqueue(start);
          String order = "";
          while (!q.isEmpty()) {
            Vertex cur = q.front();
            q.dequeue();
            if (order.length() > 0) order += "->";
            order += cur.getID();
            List<Vertex> nbrs = g.getNeighbours(cur);
            nbrs.toFirst();
            while (nbrs.hasAccess()) {
              Vertex n = nbrs.getContent();
              if (!n.isMarked()) {
                n.setMark(true);
                q.enqueue(n);
              }
              nbrs.next();
            }
          }
          return order;
        }

        static String dfs(Graph g, Vertex start) {
          g.setAllVertexMarks(false);
          Stack<Vertex> st = new Stack<Vertex>();
          st.push(start);
          String order = "";
          while (!st.isEmpty()) {
            Vertex cur = st.top();
            st.pop();
            if (cur.isMarked()) continue;
            cur.setMark(true);
            if (order.length() > 0) order += "->";
            order += cur.getID();
            List<Vertex> nbrs = g.getNeighbours(cur);
            nbrs.toFirst();
            while (nbrs.hasAccess()) {
              Vertex n = nbrs.getContent();
              if (!n.isMarked()) {
                st.push(n);
              }
              nbrs.next();
            }
          }
          return order;
        }

        public static void main(String[] args) {
          Graph g = new Graph();
          System.out.println("empty=" + g.isEmpty());

          Vertex a = new Vertex("A");
          Vertex b = new Vertex("B");
          Vertex c = new Vertex("C");
          Vertex d = new Vertex("D");
          Vertex e = new Vertex("E");
          g.addVertex(a);
          g.addVertex(b);
          g.addVertex(c);
          g.addVertex(d);
          g.addVertex(e);

          Edge ab = new Edge(a, b, 2.5);
          Edge ac = new Edge(a, c, 1.0);
          Edge bd = new Edge(b, d, 3.0);
          Edge cd = new Edge(c, d, 4.0);
          Edge de = new Edge(d, e, 5.5);
          g.addEdge(ab);
          g.addEdge(ac);
          g.addEdge(bd);
          g.addEdge(cd);
          g.addEdge(de);

          System.out.println("emptyAfter=" + g.isEmpty());
          System.out.println("getVertexC=" + g.getVertex("C").getID());
          System.out.println("weightAB=" + g.getEdge(b, a).getWeight());
          ab.setWeight(7.5);
          System.out.println("weightAB2=" + g.getEdge(a, b).getWeight());

          System.out.println("bfs=" + bfs(g, a));
          System.out.println("allVMarked=" + g.allVerticesMarked());
          System.out.println("dfs=" + dfs(g, a));

          g.setAllEdgeMarks(true);
          System.out.println("allEMarked=" + g.allEdgesMarked());
          de.setMark(false);
          System.out.println("allEMarked2=" + g.allEdgesMarked());

          g.removeEdge(cd);
          System.out.println("cdGone=" + (g.getEdge(c, d) == null));
          g.removeVertex(d);
          System.out.println("dGone=" + (g.getVertex("D") == null));
          System.out.println("deGone=" + (g.getEdge(d, e) == null));

          int remainingEdges = 0;
          List<Edge> allEdges = g.getEdges();
          allEdges.toFirst();
          while (allEdges.hasAccess()) {
            remainingEdges++;
            allEdges.next();
          }
          System.out.println("remainingEdges=" + remainingEdges);
        }
      }
    `,
  },
  {
    name: "Generic interface bridge dispatch: Tricky implements ComparableContent<Tricky> with isLess(String) before isLess(Tricky)",
    mainSource: `
      class Tricky implements ComparableContent<Tricky> {
        int score;
        Tricky(int score) { this.score = score; }

        public boolean isLess(String wrongOverload) { return true; }
        public boolean isGreater(String wrongOverload) { return true; }
        public boolean isEqual(String wrongOverload) { return true; }

        public boolean isLess(Tricky other) { return this.score < other.score; }
        public boolean isGreater(Tricky other) { return this.score > other.score; }
        public boolean isEqual(Tricky other) { return this.score == other.score; }
      }

      public class Main {
        static String inorder(BinarySearchTree<Tricky> t) {
          if (t == null || t.isEmpty()) return "";
          return inorder(t.getLeftTree()) + t.getContent().score + " " + inorder(t.getRightTree());
        }

        public static void main(String[] args) {
          BinarySearchTree<Tricky> bst = new BinarySearchTree<>();
          bst.insert(new Tricky(30));
          bst.insert(new Tricky(10));
          bst.insert(new Tricky(20));
          bst.insert(new Tricky(40));
          System.out.println(inorder(bst).trim());
        }
      }
    `,
  },
  {
    name: "Cross-interface cast (JLS §5.5.1): (Scored) namedRef compiles and dispatches cleanly",
    mainSource: `
      interface Named { String getName(); }
      interface Scored { int getScore(); }

      class Player implements Named, Scored {
        String name;
        int score;
        Player(String name, int score) { this.name = name; this.score = score; }
        public String getName() { return this.name; }
        public int getScore() { return this.score; }
      }

      public class Main {
        public static void main(String[] args) {
          Named namedRef = new Player("Ada", 99);
          Scored scoredRef = (Scored) namedRef;
          System.out.println(namedRef.getName() + ":" + scoredRef.getScore());
        }
      }
    `,
  },
];

describe("NRW Abitur Stdlib (All 9 Pure-Java Classes) + OpenJDK 25 Differential Oracle", { timeout: ORACLE_TIMEOUT_MS }, () => {
  const oracleAvailable = isJavaOracleAvailable();
  let oracle: WarmJavaOracle | null = null;

  beforeAll(async () => {
    if (oracleAvailable) {
      const jdk = resolveLocalJdk();
      expect(jdk).not.toBeNull();
      oracle = new WarmJavaOracle();
      await oracle.start();
    }
  }, ORACLE_TIMEOUT_MS);

  afterAll(async () => {
    if (oracle) {
      await oracle.stop();
    }
  });

  it("exports all 9 official NRW Abitur classes", () => {
    const names = NRW_STDLIB_MODULES.map((m) => m.className).sort();
    expect(names).toEqual([
      "BinarySearchTree",
      "BinaryTree",
      "ComparableContent",
      "Edge",
      "Graph",
      "List",
      "Queue",
      "Stack",
      "Vertex",
    ]);
  });

  for (const tc of NRW_CASES) {
    it(tc.name, async () => {
      const userFiles = [{ uri: "ws:///Main.java", source: tc.mainSource }];
      const allFiles = [...getNrwStdlibSources(userFiles), ...userFiles];

      const vmRes = compileAndRunJava(allFiles);
      expect(vmRes.compiled, JSON.stringify(vmRes.diagnostics)).toBe(true);
      expect(vmRes.exitStatus, vmRes.trap?.message).toBe("ok");

      if (oracle) {
        const oracleFiles: OracleSourceFile[] = [
          ...NRW_STDLIB_MODULES.map((m) => ({ name: m.fileName, source: m.source })),
          { name: "Main.java", source: tc.mainSource },
        ];
        const ref = await oracle.runCase({ files: oracleFiles, mainClass: "Main" });
        expect(ref.compiled, JSON.stringify(ref)).toBe(true);
        expect(ref.exception, ref.exception ?? "").toBeNull();
        expect(vmRes.stdout).toBe(ref.stdout);
      }
    });
  }

  describe("own classes with the names of exam classes", () => {
    const ownVersion = (name: string): string =>
      NRW_STDLIB_MODULES.find((m) => m.className === name)!.source.replace(/^public /, "");
    const run = (ownClasses: string, body: string) =>
      compileAndRunJavaWithStdlib(`${ownClasses}\npublic class Main { public static void main(String[] args) { ${body} } }`);
    const errorsOf = (res: ReturnType<typeof run>) =>
      res.diagnostics.filter((d) => d.severity === "error").map((d) => `${d.uri} ${d.message}`);
    const GRAPH = `Graph g = new Graph(); Vertex a = new Vertex("A"); Vertex b = new Vertex("B");
      g.addVertex(a); g.addVertex(b); g.addEdge(new Edge(a, b, 2.5));`;
    const LIST_OF_VERTICES = `List<Vertex> l = g.getVertices(); l.toFirst(); while (l.hasAccess()) { System.out.print(l.getContent().getID()); l.next(); }`;
    const OTHER_LIST = "class List { int n; List(int n) { this.n = n; } int size() { return n; } }";

    it.each([
      ["another List", OTHER_LIST, `System.out.print(new List(3).size() + " " + g.getEdge(a, b).getWeight() + g.getVertices().isEmpty());`, "3 2.5false"],
      ["another List beside a complete Vertex", OTHER_LIST + ownVersion("Vertex"), `System.out.print(g.getVertex("B") == b);`, "true"],
      ["another List, whose objects are no lists of the graph", OTHER_LIST,
        `Object o = g.getVertices(); System.out.print((o instanceof List) + " " + o.toString().startsWith("List@"));`, "false true"],
      ["a complete List", ownVersion("List"), LIST_OF_VERTICES, "AB"],
      ["a complete Vertex", ownVersion("Vertex"), LIST_OF_VERTICES, "AB"],
      ["a complete Edge", ownVersion("Edge"), LIST_OF_VERTICES, "AB"],
      ["complete versions of all three", ownVersion("List") + ownVersion("Vertex") + ownVersion("Edge"), LIST_OF_VERTICES, "AB"],
    ])("Graph works next to %s", (_, ownClasses, body, output) => {
      const res = run(ownClasses, `${GRAPH} ${body}`);
      expect(errorsOf(res)).toEqual([]);
      expect(res.stdout).toBe(output);
    });

    it.each([
      ["List", OTHER_LIST, "System.out.print(new List(3).size());", "3"],
      ["Vertex", "class Vertex { int x = 4; }", "System.out.print(new Vertex().x + \"\" + new Graph().isEmpty());", "4true"],
      ["Edge", "class Edge { int x = 4; }", "System.out.print(new Edge().x + \"\" + new Graph().isEmpty());", "4true"],
      ["ComparableContent", "class ComparableContent { int x = 4; }", "System.out.print(new ComparableContent().x + \"\" + new BinarySearchTree().isEmpty());", "4true"],
    ])("the own %s runs, whatever it looks like", (_, ownClasses, body, output) => {
      const res = run(ownClasses, body);
      expect(errorsOf(res)).toEqual([]);
      expect(res.stdout).toBe(output);
    });

    it("tells the two classes apart in messages about the program", () => {
      expect(errorsOf(run("class Vertex { int x; }", "new Graph().addVertex(new Vertex());"))).toEqual([
        "ws:///Main.java Hier wird ein Wert vom Typ '(Vertex)' erwartet, aber der Ausdruck hat den Typ '(Vertex)'. Beide heißen gleich, sind aber verschieden, zum Beispiel eine eigene Klasse und eine der Bibliothek.",
      ]);
      expect(errorsOf(run(OTHER_LIST, `${GRAPH} List l = g.getVertices();`))).toEqual([
        "ws:///Main.java Hier wird ein Wert vom Typ 'List' erwartet, aber der Ausdruck hat den Typ 'List<Vertex>'.",
      ]);
    });

    it("reports a mistake in the own List only there", () => {
      const broken = ownVersion("List").replace("return this.", "return this.fehlt + this.");
      expect(errorsOf(run(broken, GRAPH)).every((e) => e.startsWith("ws:///Main.java"))).toBe(true);
    });
  });

  it("rejects mismatched generic method argument (List<String>.append(new Vertex('V'))) at compile time", () => {
    const res = compileAndRunJavaWithStdlib(`
      public class Main {
        public static void main(String[] args) {
          List<String> list = new List<>();
          list.append(new Vertex("V"));
        }
      }
    `);
    expect(res.compiled).toBe(false);
    expect(res.diagnostics.some((d) => d.severity === "error")).toBe(true);
  });

  it("lexer-backed type scan ignores comments and string literals mentioning stdlib classes", () => {
    const source = `
      // Uses class List and interface ComparableContent
      public class Main {
        public static void main(String[] args) {
          String hint = "class Turtle and class Assertions";
          List<String> list = new List<>();
          list.append(hint);
          list.toFirst();
          Turtle t = new Turtle();
          t.forward(10.0);
          System.out.println(list.getContent());
        }
      }
    `;
    const res = compileAndRunJavaWithStdlib(source);
    expect(res.compiled, JSON.stringify(res.diagnostics)).toBe(true);
    expect(res.exitStatus, res.trap?.message).toBe("ok");
    expect(res.stdout).toBe("class Turtle and class Assertions\n");

    expect(
      detectJavaCompilationMode(`// class Fake\nvoid main() { IO.println("class AlsoFake"); }`),
    ).toBe("compact_source");
    expect(detectJavaCompilationMode(`public class RealMain {}`)).toBe("standard");
  });
});
