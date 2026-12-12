import { describe, expect, it } from "vitest";
import {
  buildJavaExtraFiles,
  parseStdinPrefillLines,
  resolveJavaActiveFileUri,
  resolveJavaConsoleNotice,
  validateJavaFileName,
  type JavaProjectFile,
} from "./java/JavaWorkspaceView.js";
import { resolvePythonConsoleNotice } from "./python/PythonWorkspaceView.js";

describe("Interactive stdin & multi-file Java UI helpers (#60, #68, #69)", () => {
  describe("awaiting_input console notices", () => {
    it("suppresses empty/idle notices in Java when awaiting_input", () => {
      expect(
        resolveJavaConsoleNotice({
          exitStatus: "awaiting_input",
          stdout: "",
          stderr: "",
          hasTrap: false,
          userDiagnosticsCount: 0,
          hasStageOutput: false,
          compilationMode: "standard",
          examMode: false,
        }),
      ).toBeNull();
    });

    it("suppresses empty/idle notices in Python when awaiting_input", () => {
      expect(
        resolvePythonConsoleNotice({
          exitStatus: "awaiting_input",
          displayedStdout: "",
          hasDiagnostics: false,
          hasStageOutput: false,
          inTimeTravelFrame: false,
          examMode: false,
        }),
      ).toBeNull();
    });
  });

  describe("parseStdinPrefillLines", () => {
    it("returns empty array for empty text and splits LF/CRLF lines cleanly", () => {
      expect(parseStdinPrefillLines("")).toEqual([]);
      expect(parseStdinPrefillLines("Anna")).toEqual(["Anna"]);
      expect(parseStdinPrefillLines("Anna\n16")).toEqual(["Anna", "16"]);
      expect(parseStdinPrefillLines("Anna\r\n16\r\n")).toEqual(["Anna", "16", ""]);
    });
  });

  describe("validateJavaFileName", () => {
    it("auto-appends .java and accepts valid Java class filenames", () => {
      expect(validateJavaFileName("Person", ["Main.java"])).toEqual({
        ok: true,
        normalized: "Person.java",
      });
      expect(validateJavaFileName("  Node_2.java  ", ["Main.java"])).toEqual({
        ok: true,
        normalized: "Node_2.java",
      });
    });

    it("rejects empty names, path traversal, invalid identifiers, and duplicates", () => {
      expect(validateJavaFileName("   ", ["Main.java"]).ok).toBe(false);
      expect(validateJavaFileName("../Evil.java", ["Main.java"]).ok).toBe(false);
      expect(validateJavaFileName("sub/Foo.java", ["Main.java"]).ok).toBe(false);
      expect(validateJavaFileName("123Bad.java", ["Main.java"]).ok).toBe(false);
      expect(validateJavaFileName("main.java", ["Main.java"]).ok).toBe(false);
    });

    it("allows renaming a file to its own existing name (case-insensitive)", () => {
      expect(validateJavaFileName("Main.java", ["Main.java"], "Main.java")).toEqual({
        ok: true,
        normalized: "Main.java",
      });
    });
  });

  describe("multi-file URI & extraFiles helpers", () => {
    it("resolves active file URI and builds extraFiles excluding active & non-Java files", () => {
      expect(resolveJavaActiveFileUri(undefined)).toBe("ws:///Main.java");
      expect(resolveJavaActiveFileUri("/Person.java")).toBe("ws:///Person.java");

      const files: readonly JavaProjectFile[] = [
        { id: 1, path: "Main.java", content: "class Main {}" },
        { id: 2, path: "Person.java", content: "class Person {}", isLocked: true },
        { id: 3, path: "README.md", content: "# Notes" },
      ];

      expect(buildJavaExtraFiles(files, "Main.java")).toEqual([
        { uri: "ws:///Person.java", source: "class Person {}" },
      ]);
      expect(buildJavaExtraFiles(undefined, undefined)).toEqual([]);
    });
  });
});
