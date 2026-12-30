import { describe, expect, it, vi } from "vitest";
import {
  MAX_IMPORT_BUNDLE_FILES,
  OIDE_PROJECT_BUNDLE_SCHEMA,
  buildProjectBundleExport,
  buildSingleFileExport,
  isValidLocalProjectPath,
  parseImportedFiles,
  sanitizeDownloadFilename,
} from "./local-file-exchange.js";

describe("local-file-exchange — single & multi-file export/import (0 browser storage)", () => {
  it("exports single source files with accurate filenames and MIME types", () => {
    const javaOut = buildSingleFileExport(
      { path: "Main.java", content: "public class Main {}\n" },
      "java",
    );
    expect(javaOut.filename).toBe("Main.java");
    expect(javaOut.mimeType).toBe("text/plain;charset=utf-8");
    expect(javaOut.content).toBe("public class Main {}\n");

    const pyOut = buildSingleFileExport({ path: "main.py", content: "print(42)\n" }, "python");
    expect(pyOut.filename).toBe("main.py");

    const sqlOut = buildSingleFileExport({ path: "query.sql", content: "SELECT 1;\n" }, "sql");
    expect(sqlOut.filename).toBe("query.sql");

    const jsonOut = buildSingleFileExport(
      { path: "automaton.json", content: "{}\n" },
      "automata",
    );
    expect(jsonOut.mimeType).toBe("application/json;charset=utf-8");
  });

  it("sanitizes unsafe filenames and rejects path traversal", () => {
    expect(sanitizeDownloadFilename("../../etc/passwd", "fallback.txt")).toBe("passwd");
    expect(sanitizeDownloadFilename("...hidden", "fallback.txt")).toBe("hidden");
    expect(sanitizeDownloadFilename("", "fallback.txt")).toBe("fallback.txt");

    expect(isValidLocalProjectPath("Main.java")).toBe(true);
    expect(isValidLocalProjectPath("src/Helper.java")).toBe(true);
    expect(isValidLocalProjectPath("../secret.java")).toBe(false);
    expect(isValidLocalProjectPath("/etc/passwd")).toBe(false);
    expect(isValidLocalProjectPath("foo\\bar.java")).toBe(false);
  });

  it("round-trips multi-file .oide-project.json bundles including task metadata & seedSql", () => {
    const exported = buildProjectBundleExport({
      moduleKind: "java",
      title: "Q2 Listen-Projekt",
      activeFilePath: "Node.java",
      instructionsMarkdown: "# Aufgabe\nImplementiere eine verkettete Liste.",
      seedSql: "CREATE TABLE items (id INTEGER PRIMARY KEY);",
      files: [
        { path: "Main.java", content: "public class Main {}" },
        { path: "Node.java", content: "public class Node { int value; }" },
      ],
      exportedAt: "2026-12-29T12:00:00.000Z",
    });

    expect(exported.filename).toBe("q2-listen-projekt.oide-project.json");
    expect(exported.mimeType).toBe("application/json;charset=utf-8");
    const raw = JSON.parse(exported.content) as Record<string, unknown>;
    expect(raw["schema"]).toBe(OIDE_PROJECT_BUNDLE_SCHEMA);

    const imported = parseImportedFiles(
      [{ filename: exported.filename, content: exported.content }],
      "python",
    );
    expect(imported.ok).toBe(true);
    if (imported.ok) {
      expect(imported.kind).toBe("bundle");
      expect(imported.moduleKind).toBe("java");
      expect(imported.title).toBe("Q2 Listen-Projekt");
      expect(imported.activeFilePath).toBe("Node.java");
      expect(imported.instructionsMarkdown).toContain("verkettete Liste");
      expect(imported.seedSql).toContain("CREATE TABLE items");
      expect(imported.files).toEqual([
        { path: "Main.java", content: "public class Main {}" },
        { path: "Node.java", content: "public class Node { int value; }" },
      ]);
    }
  });

  it("imports multiple .java files or multiple HTML/CSS/JS web files at once", () => {
    const multiJava = parseImportedFiles(
      [
        { filename: "Person.java", content: "public class Person {}" },
        { filename: "Main.java", content: "public class Main {}" },
      ],
      "sql",
    );
    expect(multiJava.ok).toBe(true);
    if (multiJava.ok) {
      expect(multiJava.moduleKind).toBe("java");
      expect(multiJava.activeFilePath).toBe("Main.java");
      expect(multiJava.files).toHaveLength(2);
    }

    const multiWeb = parseImportedFiles(
      [
        { filename: "index.html", content: "<!doctype html><html><body>Hi</body></html>" },
        { filename: "style.css", content: "body { color: red; }" },
        { filename: "app.js", content: "console.log('ok');" },
      ],
      "java",
    );
    expect(multiWeb.ok).toBe(true);
    if (multiWeb.ok) {
      expect(multiWeb.moduleKind).toBe("web");
      expect(multiWeb.activeFilePath).toBe("project.web.json");
      const doc = JSON.parse(multiWeb.files[0]!.content) as {
        schema: string;
        entryHtml: string;
        files: { path: string }[];
      };
      expect(doc.schema).toBe("oide.web.v1");
      expect(doc.entryHtml).toBe("index.html");
      expect(doc.files.map((f) => f.path)).toEqual(["index.html", "style.css", "app.js"]);
    }
  });

  it("rejects malformed bundles, path traversal inside bundles, and excessive file counts", () => {
    expect(
      parseImportedFiles(
        [{ filename: "broken.oide-project.json", content: "{ not json" }],
        "java",
      ).ok,
    ).toBe(false);

    expect(
      parseImportedFiles(
        [
          {
            filename: "evil.oide-project.json",
            content: JSON.stringify({
              schema: OIDE_PROJECT_BUNDLE_SCHEMA,
              moduleKind: "java",
              files: [{ path: "../evil.java", content: "x" }],
            }),
          },
        ],
        "java",
      ).ok,
    ).toBe(false);

    const tooMany = Array.from({ length: MAX_IMPORT_BUNDLE_FILES + 1 }, (_, i) => ({
      filename: `C${i}.java`,
      content: `public class C${i} {}`,
    }));
    expect(parseImportedFiles(tooMany, "java").ok).toBe(false);
  });

  it("performs zero writes to browser storage (safe on auth.sharedDevice === true)", () => {
    const localSetItem = vi.fn();
    const sessionSetItem = vi.fn();
    const idbOpen = vi.fn();
    vi.stubGlobal("localStorage", { setItem: localSetItem, getItem: vi.fn() });
    vi.stubGlobal("sessionStorage", { setItem: sessionSetItem, getItem: vi.fn() });
    vi.stubGlobal("indexedDB", { open: idbOpen });
    try {
      const bundle = buildProjectBundleExport({
        moduleKind: "sql",
        files: [{ path: "query.sql", content: "SELECT 1;" }],
      });
      const parsed = parseImportedFiles(
        [{ filename: bundle.filename, content: bundle.content }],
        "sql",
      );
      expect(parsed.ok).toBe(true);
      expect(localSetItem).not.toHaveBeenCalled();
      expect(sessionSetItem).not.toHaveBeenCalled();
      expect(idbOpen).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
