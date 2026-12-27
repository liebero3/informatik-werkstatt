/** Folder names for hidden tests, in lower case. */
const HIDDEN_TEST_FOLDERS: ReadonlySet<string> = new Set([
  "hidden_tests",
  "hidden-tests",
  ".hidden-tests",
  "__hidden_tests__",
]);

/** True for files in a folder for hidden tests, even if nobody marked the file itself as hidden. */
export function isHiddenTestConventionPath(filePath: string): boolean {
  return filePath
    .toLowerCase()
    .split("/")
    .some((segment) => HIDDEN_TEST_FOLDERS.has(segment));
}
