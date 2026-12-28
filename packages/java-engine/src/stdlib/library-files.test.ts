import { afterEach, describe, expect, it, vi } from "vitest";
import type * as LspModule from "../lsp/index.js";
import type * as SemanticsModule from "../semantics/index.js";
import type * as SyntaxModule from "../syntax/index.js";
import type { SyntaxNode } from "../syntax/index.js";
import type * as StdlibModule from "./index.js";

const readFiles = vi.hoisted((): string[] => []);
vi.mock("../syntax/index.js", async (importOriginal) => {
  const original = await importOriginal<typeof SyntaxModule>();
  const parseJava: typeof original.parseJava = (source, options) => {
    readFiles.push(options?.uri ?? "");
    return original.parseJava(source, options);
  };
  return { ...original, parseJava };
});

interface Engine {
  readonly stdlib: typeof StdlibModule;
  readonly semantics: typeof SemanticsModule;
  readonly lsp: typeof LspModule;
}

/** The engine as after its start: no file of the library has been read. */
async function freshEngine(): Promise<Engine> {
  vi.resetModules();
  return {
    stdlib: await import("./index.js"),
    semantics: await import("../semantics/index.js"),
    lsp: await import("../lsp/index.js"),
  };
}

const main = (body: string, classes = ""): string =>
  `import java.util.*;\n${classes}\npublic class Main {\n  public static void main(String[] args) {\n    ${body}\n  }\n}`;

const LISTS = `ArrayList<Integer> list = new ArrayList<>(); list.add(3); list.add(4); int sum = 0; for (int i : list) sum += i;
    HashMap<String, Integer> map = new HashMap<>(); map.put("a", sum); System.out.println(list + " " + map);`;
const CATCH = `try { Object o = null; o.toString(); } catch (RuntimeException e) { System.out.println("caught " + e); }`;

const PROGRAMS: Readonly<Record<string, string>> = {
  lists: main(LISTS),
  exceptions: main(`${CATCH} throw new IllegalStateException("end");`),
  "own ArrayList": main(
    `ArrayList list = new ArrayList(); System.out.println(list.size()); HashMap<String, Integer> map = new HashMap<>(); map.put("a", 1); System.out.println(map.keySet()); ${CATCH}`,
    "class ArrayList { int size() { return 42; } }",
  ),
  "another own ArrayList": main(
    `ArrayList<String> list = new ArrayList<>(); list.first = "x"; System.out.println(list.first.length() + 1);`,
    "class ArrayList<T> { T first; }",
  ),
  "own List": main(
    `List own = new List(); System.out.println(own); Queue<String> queue = new Queue<>(); queue.enqueue("q"); System.out.println(queue.front()); ${LISTS}`,
    `class List { public String toString() { return "own list"; } }`,
  ),
  "own Exception": main(
    `System.out.println(new Exception().code); ${CATCH} int[] none = new int[0]; none[1] = 2;`,
    "class Exception { int code = 7; }",
  ),
  "own Comparable": main(`Comparable c = new Comparable(); System.out.println(c.x); ${LISTS}`, "class Comparable { int x = 5; }"),
  functions: main(
    `ArrayList<String> list = new ArrayList<>(); list.add("bb"); list.add("a"); list.sort(Comparator.comparing(String::length)); list.forEach(s -> System.out.println(s));`,
    "import java.util.function.*;",
  ),
  "wrong types": main(`ArrayList<Integer> list = new ArrayList<>(); list.add("text"); int n = list;`),
  "checked exception": main(`throw new Exception("not announced");`),
};

const TESTS = `import org.junit.jupiter.api.*; import static org.junit.jupiter.api.Assertions.*; import java.util.*;
class ListTest {
  ArrayList<Integer> list = new ArrayList<>();
  @BeforeEach void fill() { list.add(1); }
  @Test void grows() { list.add(2); assertEquals(2, list.size()); }
  @Test void isFresh() { assertEquals(1, list.size()); }
  @Test void fails() { assertEquals(5, list.get(0)); }
  @Test void breaks() { list.get(9); }
}`;

/** What a program does, and what the editor and the tests say. */
const ACTIONS: readonly (readonly [name: string, run: (engine: Engine) => unknown])[] = [
  ...Object.entries(PROGRAMS).flatMap(([name, source]) => [
    [
      `run: ${name}`,
      ({ stdlib }: Engine): unknown => {
        const { stdout, stderr, exitStatus, trap, diagnostics, stepsExecuted } = stdlib.compileAndRunJavaWithStdlib(source);
        return { stdout, stderr, exitStatus, trap, diagnostics, stepsExecuted };
      },
    ] as const,
    [
      `editor: ${name}`,
      ({ lsp }: Engine): unknown => new lsp.JavaLanguageService().getDiagnostics("ws:///Main.java", source),
    ] as const,
  ]),
  [
    "tests",
    ({ stdlib }: Engine): unknown => {
      const { diagnostics, cases } = stdlib.runJUnitTests(TESTS);
      return { diagnostics, cases: cases.map(({ durationMs: _, ...found }) => found) };
    },
  ],
];

const isOfLibrary = (uri: string): boolean => uri.startsWith("stdlib:");
/** The class that starts a test belongs to the program. */
const isRunner = (uri: string): boolean => uri.includes("Runner");

/** Everything the rest of the engine can ask a node for, and the names of its fields. */
function describeTree(node: SyntaxNode): unknown {
  return [
    ...[node.id, node.kind, node.span, node.fullSpan, Object.keys(node).sort().join()],
    ...node.tokens().map((token) => [token.kind, token.text, token.span, token.fullSpan, Object.keys(token).sort().join()]),
    ...node.children().map(describeTree),
  ];
}

describe("the library is read once", { timeout: 60_000 }, () => {
  afterEach(() => {
    readFiles.length = 0;
  });

  it.each<readonly [name: string, run: (engine: Engine) => unknown, ofProgram: number]>([
    ["running", ({ stdlib }) => stdlib.compileAndRunJavaWithStdlib(PROGRAMS["exceptions"]!), 0],
    ["running with own library names", ({ stdlib }) => stdlib.compileAndRunJavaWithStdlib(PROGRAMS["own Exception"]!), 0],
    ["checking in the editor", ({ lsp }) => new lsp.JavaLanguageService().getDiagnostics("ws:///Main.java", PROGRAMS["exceptions"]!), 0],
    ["testing", ({ stdlib }) => stdlib.runJUnitTests(TESTS), 4],
  ])("%s again only reads the files of the program", async (_, run, startedTests) => {
    const engine = await freshEngine();
    run(engine);
    const ofLibrary = (): readonly string[] => readFiles.filter((uri) => isOfLibrary(uri) && !isRunner(uri));
    expect(ofLibrary().length).toBeGreaterThan(5);

    readFiles.length = 0;
    run(engine);
    expect(ofLibrary()).toEqual([]);
    expect(readFiles.filter((uri) => !isOfLibrary(uri)).length).toBeGreaterThan(0);
    expect(readFiles.filter(isRunner)).toHaveLength(startedTests);
  });

  it("even the first tests read each file of the library only once", async () => {
    const { stdlib } = await freshEngine();
    stdlib.runJUnitTests(TESTS);
    const ofLibrary = readFiles.filter((uri) => isOfLibrary(uri) && !isRunner(uri));
    expect(ofLibrary).toEqual([...new Set(ofLibrary)]);
  });

  it("keeps nothing of the program", async () => {
    const { semantics } = await freshEngine();
    const analyze = () => semantics.analyzeProgram([{ uri: "ws:///Main.java", source: PROGRAMS["lists"]! }]).files;
    const [first, second] = [analyze(), analyze()];
    const isShared = first.map((file, i) => [file.uri, file.parseResult === second[i]!.parseResult]);
    expect(isShared).toEqual(first.map(({ uri }) => [uri, isOfLibrary(uri)]));
  });

  it("keeps one version of a file: the last one", async () => {
    const { semantics } = await freshEngine();
    const parse = (source: string) =>
      semantics.analyzeProgram([{ uri: "stdlib:///util/Box.java", source }]).files.find(({ uri }) => uri.endsWith("Box.java"))!.parseResult;
    const box = parse("class Box { }");
    expect(parse("class Box { }")).toBe(box);
    const other = parse("class $Java$Box { }");
    expect(other.source).toBe("class $Java$Box { }");
    expect(parse("class $Java$Box { }")).toBe(other);
    expect(parse("class Box { }")).not.toBe(box);
  });
});

describe("programs do not influence each other", { timeout: 120_000 }, () => {
  it("each gives the same as in an engine of its own, in any order", async () => {
    const alone = new Map<string, unknown>();
    for (const [name, run] of ACTIONS) alone.set(name, run(await freshEngine()));
    const failing = [...alone].filter(([, found]) => JSON.stringify(found).includes('"compile_error"')).map(([name]) => name);
    expect(failing).toEqual(["run: wrong types", "run: checked exception"]);

    const shared = await freshEngine();
    const middle = Math.floor(ACTIONS.length / 2);
    const orders = [ACTIONS, ACTIONS.toReversed(), [...ACTIONS.slice(middle), ...ACTIONS.slice(0, middle)]];
    for (const order of orders) {
      for (const [name, run] of order) expect(run(shared), name).toEqual(alone.get(name));
    }
  });

  it("nothing changes the parsed library", async () => {
    const engine = await freshEngine();
    const { parseJava } = await import("../syntax/index.js");
    const analyze = () =>
      engine.semantics.analyzeProgram([
        ...engine.stdlib.getStdlibSources(),
        { uri: "ws:///Main.java", source: PROGRAMS["exceptions"]! },
      ]).files;
    const before = analyze();
    for (const [, run] of ACTIONS) run(engine);
    let compared = 0;
    for (const { uri, parseResult } of [...before, ...analyze()]) {
      if (!isOfLibrary(uri)) continue;
      const { root, diagnostics } = parseJava(parseResult.source, { uri, compilationMode: "standard" });
      expect(describeTree(parseResult.root), uri).toEqual(describeTree(root));
      expect(parseResult.diagnostics, uri).toEqual(diagnostics);
      compared += 1;
    }
    expect(compared).toBeGreaterThan(20);
  });
});
