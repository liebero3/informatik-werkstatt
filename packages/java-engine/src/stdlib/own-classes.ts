/**
 * Fits the library to programs with own classes that have the names of library classes
 * (`@oide/java-engine/stdlib`). This is the only place that decides about it for all modules.
 *
 * Clean-room MIT implementation. Zero external dependencies.
 */

import type { CompilationUnitMode } from "../contracts/index.js";
import {
  analyzeProgram,
  libraryInterfaceNames,
  qualifiedLibraryName,
  withLibraryNames,
  type SourceFileInput,
} from "../semantics/index.js";

/** Library classes whose code uses other library classes. */
const NEEDS: Readonly<Record<string, readonly string[]>> = {
  Edge: ["Vertex"],
  Graph: ["List", "Vertex", "Edge"],
  BinarySearchTree: ["ComparableContent"],
  HashMap: ["ArrayList"],
  DatabaseConnector: ["QueryResult"],
  Server: ["Client", "$OideNetHub"],
  Client: ["Server", "$OideNetHub"],
  $OideNetHub: ["Server", "Client"],
  GridWorld: ["GridRobot"],
  Assertions: ["Executable"],
};

const classNameOf = (uri: string): string => /([\w$]+)\.java$/.exec(uri)![1]!;

/** Library classes inside others: `ListNode`. */
const innerClassNames = (source: string): readonly string[] =>
  [...source.matchAll(/\bstatic class ([\w$]+)/g)].map((found) => found[1]!);

/** All selections from `names`, smaller ones first. */
const selections = (names: readonly string[]): readonly (readonly string[])[] =>
  names
    .reduce<readonly (readonly string[])[]>((all, name) => [...all, ...all.map((some) => [...some, name])], [[]])
    .toSorted((a, b) => a.length - b.length);

/**
 * The files of `library` that go with the program.
 *
 * An own class replaces the one of the library. Classes from the exam have no package. So an own
 * `List` with the methods of the exam also serves the `Graph` of the library, as it does in Java.
 * If `Graph` cannot work with it, Java would report an error in the middle of `Graph`; here `Graph`
 * keeps the `List` of the library under another name. Without `Graph` nobody needs that `List`, and
 * both are left out. Inner classes of the library never get in the way of own classes.
 */
export function fitLibraryToOwnClasses(
  library: readonly SourceFileInput[],
  userFiles: readonly SourceFileInput[],
  ownNames: ReadonlySet<string>,
  compilationMode: CompilationUnitMode = "standard",
): readonly SourceFileInput[] {
  const names = library.map(({ uri }) => classNameOf(uri));
  const isReplaced = (name: string): boolean => ownNames.has(name);
  const filesFor = (isIncluded: (name: string) => boolean, kept: readonly string[]): readonly SourceFileInput[] =>
    library
      .filter((_, i) => (isReplaced(names[i]!) ? kept.includes(names[i]!) : isIncluded(names[i]!)))
      .map(({ uri, source }) => ({
        uri,
        // The analyzer adds the interfaces itself, as it does with the exceptions.
        source: withLibraryNames(source, [...kept, ...innerClassNames(source), ...libraryInterfaceNames()], ownNames),
      }));
  if (!names.some(isReplaced)) return filesFor(() => true, []);

  const withNeeds = (roots: readonly string[]): ReadonlySet<string> => {
    const found = new Set(roots);
    for (const name of found) for (const need of NEEDS[name] ?? []) found.add(need);
    return found;
  };
  const words = new Set(userFiles.flatMap(({ source }) => source.match(/[\w$]+/g) ?? []));
  const needed = withNeeds(names.filter((name) => words.has(name) && !isReplaced(name)));

  const failingByKept = new Map<string, ReadonlySet<string>>();
  const failing = (kept: readonly string[]): ReadonlySet<string> => {
    const known = failingByKept.get(kept.join());
    if (known !== undefined) return known;
    const { diagnostics } = analyzeProgram([...filesFor((name) => needed.has(name), kept), ...userFiles], { compilationMode });
    const errors = diagnostics.filter(({ severity, uri }) => severity === "error" && uri.startsWith("stdlib:"));
    const found = new Set(errors.map(({ uri }) => classNameOf(uri)));
    failingByKept.set(kept.join(), found);
    return found;
  };

  // An own class never takes the place of one that has a package in Java.
  let kept: readonly string[] = [...needed].filter((name) => isReplaced(name) && qualifiedLibraryName(name) !== null);
  // `Edge` before `Graph`: what the smaller one needs from the library, the larger one needs as well.
  const users = [...needed]
    .filter((name) => !isReplaced(name))
    .map((name) => [...withNeeds([name])])
    .toSorted((a, b) => a.length - b.length);
  for (const classes of users) {
    const open = classes.filter((name) => isReplaced(name) && !kept.includes(name));
    const attempts = selections(open).map((more) => [...kept, ...more]);
    // With the last one, all of `classes` come from the library.
    kept = attempts.find((attempt) => attempt === attempts.at(-1) || !classes.some((name) => failing(attempt).has(name)))!;
  }
  return filesFor((name) => needed.has(name) || ![...withNeeds([name])].some(isReplaced), kept);
}
