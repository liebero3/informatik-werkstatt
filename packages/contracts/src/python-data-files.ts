import { isHiddenTestConventionPath } from "./hidden-tests.js";

/**
 * True for paths of visible files that a Python program may open, e.g. with
 * `GridWorld.load("level.grid.json")`. The IDE and the grader both use this rule, so a program finds
 * the same files in both.
 */
export function isPythonDataFile(path: string): boolean {
  return path.toLowerCase().endsWith(".json") && !isHiddenTestConventionPath(path);
}
