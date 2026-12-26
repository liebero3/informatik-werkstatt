/** Folder names for hidden tests. Such files stay out of programs even if nobody marked them as hidden. */
const HIDDEN_TEST_FOLDERS: ReadonlySet<string> = new Set([
  "hidden_tests",
  "hidden-tests",
  ".hidden-tests",
  "__hidden_tests__",
]);

/**
 * True for project files that a Python program may open, e.g. with `GridWorld.load("level.grid.json")`.
 * The IDE and the grader both use this rule, so a program finds the same files in both.
 */
export function isPythonDataFile(path: string): boolean {
  const lowerPath = path.toLowerCase();
  return (
    lowerPath.endsWith(".json") &&
    !lowerPath.split("/").some((segment) => HIDDEN_TEST_FOLDERS.has(segment))
  );
}
