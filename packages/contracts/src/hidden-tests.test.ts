import { describe, expect, it } from "vitest";
import { isHiddenTestConventionPath, isPythonDataFile } from "./index.js";

const HIDDEN_PATHS = [
  "hidden_tests/a.json",
  "aufgabe/Hidden-Tests/a.json",
  ".hidden-tests/a.json",
  "__HIDDEN_TESTS__/a.json",
];

describe("folders for hidden tests", () => {
  it("recognises them at any level and in any case", () => {
    for (const path of HIDDEN_PATHS) expect(isHiddenTestConventionPath(path), path).toBe(true);
    for (const path of ["hidden_tests.json", "mein-hidden_tests/a.json", "tests/a.json"]) {
      expect(isHiddenTestConventionPath(path), path).toBe(false);
    }
  });

  it("keeps their files away from Python programs", () => {
    for (const path of ["level.grid.json", "welten/Eins.JSON", "hidden_tests.json"]) {
      expect(isPythonDataFile(path), path).toBe(true);
    }
    for (const path of ["main.py", ...HIDDEN_PATHS]) expect(isPythonDataFile(path), path).toBe(false);
  });
});
