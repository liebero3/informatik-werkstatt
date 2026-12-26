import { describe, expect, it } from "vitest";
import { isPythonDataFile } from "./python-data-files.js";

describe("isPythonDataFile", () => {
  it("accepts JSON files outside of folders for hidden tests", () => {
    for (const path of ["level.grid.json", "welten/Eins.JSON", "hidden_tests.json", "mein-hidden_tests/a.json"]) {
      expect(isPythonDataFile(path), path).toBe(true);
    }
    for (const path of [
      "main.py",
      "hidden_tests/a.json",
      "aufgabe/Hidden-Tests/a.json",
      ".hidden-tests/a.json",
      "__hidden_tests__/a.json",
    ]) {
      expect(isPythonDataFile(path), path).toBe(false);
    }
  });
});
