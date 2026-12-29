import { describe, expect, it } from "vitest";
import type { Diagnostic } from "@oide/java-engine/contracts";
import { lexJava, TokenKind } from "@oide/java-engine/syntax";
import {
  buildJavaExtraFiles,
  filterEditorDiagnosticsForFile,
  parseStdinPrefillLines,
  resolveJavaActiveFileUri,
  resolveJavaConsoleNotice,
  validateJavaFileName,
  type JavaProjectFile,
} from "./java/JavaWorkspaceView.js";
import { createDefaultJavaClassContent, JAVA_FILE_NAME_RE } from "./meta/java-file-name.js";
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

    it("accepts umlauts and other accented Latin letters", () => {
      for (const name of ["Übung", "Schüler", "Größe", "Café", "STRAẞE", "Łódź"]) {
        expect(validateJavaFileName(name, ["Main.java"])).toEqual({
          ok: true,
          normalized: `${name}.java`,
        });
      }
      expect(validateJavaFileName("übung.java", ["Übung.java"]).ok).toBe(false);
    });

    it("treats decomposed umlauts like typed ones", () => {
      const decomposed = "Übung.java".normalize("NFD");
      expect(decomposed).not.toBe("Übung.java");
      expect(validateJavaFileName(decomposed, ["Main.java"])).toEqual({
        ok: true,
        normalized: "Übung.java",
      });
      expect(validateJavaFileName(decomposed, ["Übung.java"]).ok).toBe(false);
    });

    it("accepts only letters that the Java lexer accepts as well", () => {
      for (let code = 0x80; code <= 0xffff; code += 1) {
        const char = String.fromCharCode(code);
        if (!JAVA_FILE_NAME_RE.test(char)) {
          continue;
        }
        const { tokens } = lexJava(char);
        expect(tokens.map((token) => token.kind), `U+${code.toString(16)}`).toEqual([
          TokenKind.Identifier,
          TokenKind.Eof,
        ]);
      }
    });

    it("keeps umlauts in the class name of a new file", () => {
      expect(createDefaultJavaClassContent("Übung.java")).toBe("public class Übung {\n\n}\n");
      expect(createDefaultJavaClassContent("Node_2.java")).toBe("public class Node_2 {\n\n}\n");
    });

    it("still rejects names that are no Java identifiers", () => {
      for (const name of ["Meine Übung", "Über-Klasse", "1Übung", "a×b", "a÷b", "Übung.txt", "Übung.java.java"]) {
        expect(validateJavaFileName(name, ["Main.java"]).ok, name).toBe(false);
      }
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

    it("isolates editor diagnostics strictly to the active file URI and exam visibility", () => {
      const makeDiag = (id: string, uri: string, examVisible = true): Diagnostic => ({
        id,
        code: "J001",
        category: "SYNTAX",
        severity: "error",
        phase: "parse",
        headline: "Fehler",
        message: "Details",
        uri,
        span: { from: 0, to: 1 },
        lineCol: { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } },
        relatedInfo: [],
        quickFixes: [],
        reportable: false,
        examVisible,
      });

      const diags = [
        makeDiag("d1", "ws:///Main.java", true),
        makeDiag("d2", "ws:///Person.java", true),
        makeDiag("d3", "ws:///Main.java", false),
      ];

      expect(
        filterEditorDiagnosticsForFile(diags, "ws:///Main.java", false).map((d) => d.id),
      ).toEqual(["d1", "d3"]);
      expect(
        filterEditorDiagnosticsForFile(diags, "ws:///Main.java", true).map((d) => d.id),
      ).toEqual(["d1"]);
      expect(
        filterEditorDiagnosticsForFile(diags, "ws:///Person.java", false).map((d) => d.id),
      ).toEqual(["d2"]);
    });
  });
});
