import { describe, expect, it, vi } from "vitest";
import {
  MAX_IMPORT_BUNDLE_FILES,
  OIDE_PROJECT_BUNDLE_SCHEMA,
  buildProjectBundleExport,
  buildSingleFileExport,
  collectShareableLocalProjectFiles,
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

    // Duplicate web basenames are deduplicated cleanly instead of crashing parseWebProjectDocument
    const dupWeb = parseImportedFiles(
      [
        { filename: "a/style.css", content: "body { color: blue; }" },
        { filename: "b/style.css", content: "body { color: green; }" },
        { filename: "index.html", content: "<!doctype html><html><body>Hi</body></html>" },
      ],
      "java",
    );
    expect(dupWeb.ok).toBe(true);
    if (dupWeb.ok) {
      const doc = JSON.parse(dupWeb.files[0]!.content) as {
        entryHtml: string;
        files: { path: string; content: string }[];
      };
      expect(doc.entryHtml).toBe("index.html");
      expect(doc.files.map((f) => f.path)).toEqual(["style.css", "index.html"]);
      expect(doc.files[0]!.content).toBe("body { color: blue; }");
    }

    // Multi-file web import without any .html file synthesizes a wrapper index.html as entryHtml
    const cssJsOnly = parseImportedFiles(
      [
        { filename: "style.css", content: "h1 { color: teal; }" },
        { filename: "app.js", content: "console.log('ready');" },
      ],
      "java",
    );
    expect(cssJsOnly.ok).toBe(true);
    if (cssJsOnly.ok) {
      expect(cssJsOnly.moduleKind).toBe("web");
      const doc = JSON.parse(cssJsOnly.files[0]!.content) as {
        entryHtml: string;
        files: { path: string; content: string }[];
      };
      expect(doc.entryHtml).toBe("index.html");
      expect(doc.files.map((f) => f.path)).toEqual(["index.html", "style.css", "app.js"]);
      expect(doc.files[0]!.content).toContain('href="style.css"');
      expect(doc.files[0]!.content).toContain('src="app.js"');
    }
  });

  it("packages multi-file web projects inside .oide-project.json bundles into project.web.json (oide.web.v1)", () => {
    const exported = buildProjectBundleExport({
      moduleKind: "web",
      title: "Web-Visitenkarte",
      activeFilePath: "index.html",
      files: [
        { path: "index.html", content: "<!doctype html><html><body><h1>Hallo</h1></body></html>" },
        { path: "style.css", content: "h1 { color: crimson; }" },
        { path: "app.js", content: "console.log('visitenkarte');" },
      ],
    });

    const imported = parseImportedFiles(
      [{ filename: exported.filename, content: exported.content }],
      "java",
    );
    expect(imported.ok).toBe(true);
    if (imported.ok) {
      expect(imported.kind).toBe("bundle");
      expect(imported.moduleKind).toBe("web");
      expect(imported.activeFilePath).toBe("project.web.json");
      expect(imported.files).toHaveLength(1);
      const doc = JSON.parse(imported.files[0]!.content) as {
        schema: string;
        entryHtml: string;
        files: { path: string; content: string }[];
      };
      expect(doc.schema).toBe("oide.web.v1");
      expect(doc.entryHtml).toBe("index.html");
      expect(doc.files.map((f) => f.path)).toEqual(["index.html", "style.css", "app.js"]);
      expect(doc.files[1]!.content).toContain("crimson");
      expect(doc.files[2]!.content).toContain("visitenkarte");
    }
  });

  it("round-trips single-file Struktogramm exports into moduleKind 'struktogramm' even with 'java' fallback (#164)", () => {
    const struktogrammJson = JSON.stringify(
      {
        version: 1,
        model: { type: "InputNode", text: "Zahl n", followElement: null },
        settings: { lang: "de", fontSize: "14", colorMode: "color", scale: "1", codeMode: "pseudocode" },
      },
      null,
      2,
    );

    const exported = buildSingleFileExport(
      { path: "struktogramm.json", content: struktogrammJson },
      "struktogramm",
    );
    expect(exported.filename).toBe("struktogramm.json");

    // Re-importing from HomeStartView (where fallback moduleKind defaults to "java")
    const importedByName = parseImportedFiles(
      [{ filename: exported.filename, content: exported.content }],
      "java",
    );
    expect(importedByName.ok).toBe(true);
    if (importedByName.ok) {
      expect(importedByName.kind).toBe("files");
      expect(importedByName.moduleKind).toBe("struktogramm");
      expect(importedByName.activeFilePath).toBe("struktogramm.json");
    }

    // Also recognizes renamed StruktoLab JSON files (including optional `// nicht zeigen` header)
    const importedRenamed = parseImportedFiles(
      [{ filename: "schleife.json", content: `// nicht zeigen\n${struktogrammJson}` }],
      "java",
    );
    expect(importedRenamed.ok).toBe(true);
    if (importedRenamed.ok) {
      expect(importedRenamed.moduleKind).toBe("struktogramm");
    }
  });

  it("excludes hidden grading tests (hiddenFromStudents / isHiddenTest) from shareable & exported files (#164)", () => {
    const workspaceShareable = collectShareableLocalProjectFiles({
      moduleKind: "java",
      source: "public class HiddenGradingTest { /* secret */ }",
      activeFilePath: "HiddenGradingTest.java",
      activeFileId: "f-hidden",
      workspaceFiles: [
        {
          id: "f-main",
          path: "Main.java",
          content: "public class Main {}",
          hiddenFromStudents: false,
        },
        {
          id: "f-hidden",
          path: "HiddenGradingTest.java",
          content: "public class HiddenGradingTest {}",
          hiddenFromStudents: true,
        },
      ],
      guestJavaFiles: [],
    });
    expect(workspaceShareable).toEqual([{ path: "Main.java", content: "public class Main {}" }]);

    // Even if caller passes the hidden file's path as activeFilePath, bundle export falls back to a visible file
    const exported = buildProjectBundleExport({
      moduleKind: "java",
      activeFilePath: "HiddenGradingTest.java",
      files: workspaceShareable,
    });
    const parsedBundle = JSON.parse(exported.content) as {
      activeFilePath: string;
      files: { path: string }[];
    };
    expect(parsedBundle.activeFilePath).toBe("Main.java");
    expect(parsedBundle.files.map((f) => f.path)).toEqual(["Main.java"]);

    const guestShareable = collectShareableLocalProjectFiles({
      moduleKind: "java",
      source: "public class Main { /* edited */ }",
      activeFilePath: "Main.java",
      activeFileId: null,
      workspaceFiles: [],
      guestJavaFiles: [
        { path: "Main.java", content: "public class Main {}" },
        { path: "SecretTest.java", content: "class SecretTest {}", isHiddenTest: true },
      ],
    });
    expect(guestShareable).toEqual([
      { path: "Main.java", content: "public class Main { /* edited */ }" },
    ]);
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
