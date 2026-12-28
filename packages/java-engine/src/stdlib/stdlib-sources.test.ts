import { describe, expect, it } from "vitest";
import { analyzeProgram } from "../semantics/index.js";
import { RESERVED_CLASS_NAMES } from "../semantics/unsupported-syntax.js";
import { extractDeclaredTypeNames, getStdlibSources } from "./index.js";

const USES = `void use() {
    Graph g = new Graph(); BinarySearchTree b = null; HashMap<String, Integer> m = new HashMap<>(); Scanner s = null;
    try { assertThrows(RuntimeException.class, null); } catch (Error e) { } finally { }
  }`;

function analyze(source: string, compilationMode: "standard" | "compact_source") {
  const files = [
    { uri: "ws:///Main.java", source: `import static org.junit.jupiter.api.Assertions.*;\nimport java.util.*;\n${source}` },
  ];
  const model = analyzeProgram([...getStdlibSources(files, { compilationMode }), ...files], { compilationMode });
  return {
    messages: model.diagnostics.filter((d) => d.uri.startsWith("stdlib:")).map((d) => `${d.uri} ${d.headline}`),
    libraryNames: [...model.classes.values()].filter((c) => c.uri.startsWith("stdlib:")).map((c) => c.name),
    ownNames: [...model.classes.values()].filter((c) => c.uri.startsWith("ws:") && !c.isCompactImplicit).map((c) => c.name),
    declaredNames: extractDeclaredTypeNames(files, compilationMode),
  };
}

const { libraryNames } = analyze(`class Main { ${USES} }`, "standard");
/** Other classes of the library, or the analyzer itself, are built on these. */
const NAMES_WITH_USERS = [
  "List", "Vertex", "Edge", "ComparableContent", "ArrayList", "InputStream", "Throwable", "Exception", "RuntimeException",
  "Executable", "Assertions", "Iterator", "Entry", "Map", "Collection",
];

/** Programs with an own `class name { }`, spelled by `declare` as another kind of type if possible. */
const PLACES: Readonly<Record<string, (declarations: string) => string>> = {
  "at the top": (d) => `${d} class Main { ${USES} }`,
  "in a class": (d) => `class Main { ${USES} ${d} }`,
  "in a class in a class": (d) => `class Main { ${USES} static class Middle { ${d} } }`,
  "in a method": (d) => `class Main { ${USES} void f() { ${d} } }`,
  "in a constructor and an initializer": (d) => `class Main { ${USES} Main() { ${d} } static { ${d} } }`,
  "in a class in a method": (d) => `class Main { ${USES} void f() { class Local { ${d} } } }`,
  "in a class without a name": (d) => `class Main { ${USES} Object o = new Object() { ${d} }; }`,
  "in an enum constant": (d) => `class Main { ${USES} } enum Color { RED { ${d} } }`,
  "in comments and texts": (d) => `class Main { ${USES} // ${d}\n /* ${d} */ String s = "${d}"; String t = """\n${d}\n"""; }`,
  "in a file with a missing brace": (d) => `class Main { ${USES} void f() { ${d}`,
  "in a file with a brace too many": (d) => `class Main { ${USES} } } ${d}`,
  "behind a broken statement": (d) => `class Main { ${USES} void f( { int x = (3; ${d} } }`,
  "in a broken condition": (d) => `class Main { ${USES} void f() { if ( ${d} { } } }`,
};

const KINDS: readonly ((name: string) => string)[] = [
  (name) => `class ${name} { }`,
  (name) => `class ${name}<T> { T value; }`,
  (name) => `interface ${name} { }`,
  (name) => `enum ${name} { ONE }`,
  (name) => `record ${name}(int x) { }`,
  (name) => `class ${name}`,
  (name) => `record ${name} { }`,
];

// Many programs, each with the whole library: give a busy machine time.
describe("the library next to own types with the names of its classes", { timeout: 30_000 }, () => {
  it("covers the names of all library classes", () => {
    expect(libraryNames).toEqual(expect.arrayContaining(NAMES_WITH_USERS));
  });

  Object.entries(PLACES).forEach(([place, program], placeIndex) => {
    const check = (declarations: string, mode: "standard" | "compact_source" = "standard"): void => {
      const { messages, ownNames, declaredNames } = analyze(program(declarations), mode);
      expect(messages, declarations).toEqual([]);
      // The library leaves out exactly the classes that the analyzer finds in the program.
      expect([...declaredNames].sort(), declarations).toEqual([...new Set(ownNames)].sort());
    };
    it(`never reports a message about its own files: all names ${place}`, () => {
      const declarations = libraryNames.map((name) => `class ${name} { }`).join(" ");
      check(declarations);
      check(declarations, "compact_source");
    });
    it(`never reports a message about its own files: one name ${place}`, () => {
      NAMES_WITH_USERS.forEach((name, i) => check(KINDS[(i + placeIndex) % KINDS.length]!(name)));
    });
  });

  it("reports an own class with a reserved name only there", () => {
    for (const name of RESERVED_CLASS_NAMES) {
      const files = [{ uri: "ws:///Main.java", source: `class ${name} { } class Main { ${USES} }` }];
      const { diagnostics } = analyzeProgram([...getStdlibSources(files), ...files]);
      expect(diagnostics.map((d) => `${d.uri} ${d.headline}`)).toEqual([
        `ws:///Main.java Die Werkstatt unterstützt eine eigene Klasse mit dem Namen '${name}' nicht.`,
      ]);
    }
  });

  it("never reports a message about its own files in a program without a class", () => {
    for (const name of NAMES_WITH_USERS) {
      const source = `${USES} void main() { class ${name} { } }`;
      expect(analyze(source, "compact_source").messages, name).toEqual([]);
    }
  });
});
