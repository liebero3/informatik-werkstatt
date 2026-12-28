import { describe, expect, it } from "vitest";
import {
  applyProjectReplace,
  applyProjectReplaceUndo,
  getAdjacentMatchIndex,
  previewProjectReplace,
  searchProjectFiles,
  undoProjectReplace,
  type ProjectSearchOptions,
  type SearchableProjectFile,
} from "./project-search.js";

const SAMPLE_PROJECT: readonly SearchableProjectFile[] = [
  {
    path: "Main.java",
    content: [
      "public class Main {",
      "  public static void main(String[] args) {",
      "    int summe = 0;",
      "    System.out.println(summe);",
      "  }",
      "}",
    ].join("\n"),
  },
  {
    path: "Helper.java",
    content: [
      "public class Helper {",
      "  // summeHelper should not match wholeWord target",
      "  public static int summeHelper(int summe) {",
      "    return summe + 1;",
      "  }",
      "}",
    ].join("\n"),
  },
  {
    path: "LockedTemplate.java",
    content: "public class LockedTemplate {\n  int summe = 99;\n}\n",
    isLocked: true,
  },
];

describe("project-search engine (#120)", () => {
  it("finds matches across the full project with 1-based line, column, and trimmed preview", () => {
    const res = searchProjectFiles(SAMPLE_PROJECT, "summe", { scope: "project" });
    expect(res.matchedFileCount).toBe(3);
    expect(res.matches).toHaveLength(7);
    expect(res.truncated).toBe(false);

    expect(res.matches[0]).toMatchObject({
      path: "Main.java",
      line: 3,
      column: 9,
      matchText: "summe",
      previewBefore: "int ",
      previewMatch: "summe",
      previewAfter: " = 0;",
      isLocked: false,
    });
    expect(res.matches[6]).toMatchObject({
      path: "LockedTemplate.java",
      line: 2,
      column: 7,
      isLocked: true,
    });
  });

  it("restricts search to active file when scope is 'current-file'", () => {
    const res = searchProjectFiles(SAMPLE_PROJECT, "summe", {
      scope: "current-file",
      activeFilePath: "Main.java",
    });
    expect(res.matchedFileCount).toBe(1);
    expect(res.matches.every((m) => m.path === "Main.java")).toBe(true);
    expect(res.matches).toHaveLength(2);
  });

  it("supports whole-word and case-sensitive matching cleanly", () => {
    const whole = searchProjectFiles(SAMPLE_PROJECT, "summe", {
      scope: "project",
      wholeWord: true,
    });
    // Excludes both `summeHelper` occurrences in Helper.java
    expect(whole.matches).toHaveLength(5);

    const caseSensitive = searchProjectFiles(SAMPLE_PROJECT, "SUMME", {
      scope: "project",
      caseSensitive: true,
    });
    expect(caseSensitive.matches).toHaveLength(0);
  });

  it("previews replacements honestly, separating editable files from locked/read-only files", () => {
    const preview = previewProjectReplace(SAMPLE_PROJECT, "summe", {
      scope: "project",
      wholeWord: true,
    });
    expect(preview.totalMatches).toBe(5);
    expect(preview.replaceableMatches).toBe(4);
    expect(preview.skippedMatches).toBe(1);
    expect(preview.affectedFiles).toEqual([
      { path: "Main.java", matchCount: 2 },
      { path: "Helper.java", matchCount: 2 },
    ]);
    expect(preview.skippedFiles).toEqual([
      { path: "LockedTemplate.java", matchCount: 1, reasonDe: "Gesperrte Datei" },
    ]);
  });

  it("executes safe replace, skips locked files, respects canReplace=false, and supports one-click undo", () => {
    const blocked = applyProjectReplace(SAMPLE_PROJECT, "summe", "gesamt", {
      scope: "project",
      wholeWord: true,
      canReplace: false,
    });
    expect(blocked.replacedCount).toBe(0);
    expect(blocked.undoSnapshot).toEqual([]);
    expect(blocked.updatedFiles).toBe(SAMPLE_PROJECT);

    const applied = applyProjectReplace(SAMPLE_PROJECT, "summe", "gesamt", {
      scope: "project",
      wholeWord: true,
      canReplace: true,
    });
    expect(applied.replacedCount).toBe(4);
    expect(applied.changedFiles).toHaveLength(2);
    expect(applied.skippedFiles).toEqual([
      { path: "LockedTemplate.java", matchCount: 1, reasonDe: "Gesperrte Datei" },
    ]);

    const mainAfter = applied.updatedFiles.find((f) => f.path === "Main.java")!;
    expect(mainAfter.content).toContain("int gesamt = 0;");
    expect(mainAfter.content).toContain("System.out.println(gesamt);");

    const lockedAfter = applied.updatedFiles.find((f) => f.path === "LockedTemplate.java")!;
    expect(lockedAfter.content).toBe(SAMPLE_PROJECT[2]!.content);

    // One-click undo restores exact prior contents
    const restored = undoProjectReplace(applied.updatedFiles, applied.undoSnapshot);
    expect(restored.map((f) => f.content)).toEqual(SAMPLE_PROJECT.map((f) => f.content));
  });

  it("wraps next/previous match index cleanly", () => {
    expect(getAdjacentMatchIndex(0, 0, "next")).toBe(-1);
    expect(getAdjacentMatchIndex(3, 0, "next")).toBe(1);
    expect(getAdjacentMatchIndex(3, 2, "next")).toBe(0);
    expect(getAdjacentMatchIndex(3, 0, "prev")).toBe(2);
    expect(getAdjacentMatchIndex(3, -1, "next")).toBe(0);
    expect(getAdjacentMatchIndex(3, -1, "prev")).toBe(2);
  });

  it("guards undo against canReplace=false and skips files that became locked/readOnly (#120)", () => {
    const applied = applyProjectReplace(SAMPLE_PROJECT, "summe", "gesamt", {
      scope: "project",
      wholeWord: true,
      canReplace: true,
    });

    // Blocked when canReplace is false (e.g. exam freeze or switched to navigator role)
    const blockedUndo = applyProjectReplaceUndo(applied.updatedFiles, applied.undoSnapshot, {
      canReplace: false,
    });
    expect(blockedUndo.restoredCount).toBe(0);
    expect(blockedUndo.updatedFiles).toBe(applied.updatedFiles);

    // If Main.java became readOnly before undo, Helper.java is restored while Main.java is skipped honestly
    const filesWithNowReadOnly = applied.updatedFiles.map((f) =>
      f.path === "Main.java" ? { ...f, readOnly: true } : f,
    );
    const partialUndo = applyProjectReplaceUndo(filesWithNowReadOnly, applied.undoSnapshot, {
      canReplace: true,
    });
    expect(partialUndo.restoredCount).toBe(1);
    expect(partialUndo.skippedFiles).toEqual([
      { path: "Main.java", matchCount: 2, reasonDe: "Schreibgeschützt" },
    ]);
    expect(partialUndo.updatedFiles.find((f) => f.path === "Main.java")?.content).toContain(
      "int gesamt = 0;",
    );
    expect(partialUndo.updatedFiles.find((f) => f.path === "Helper.java")?.content).toContain(
      "return summe + 1;",
    );
  });

  it("caps previewProjectReplace matches cleanly via maxMatches (#120)", () => {
    const capped = previewProjectReplace(SAMPLE_PROJECT, "summe", {
      scope: "project",
      maxMatches: 2,
    });
    expect(capped.totalMatches).toBe(2);
    expect(capped.truncated).toBe(true);
  });

  describe("locked regions inside an editable file", () => {
    const start = "// @oide:locked-start";
    const end = "// @oide:locked-end";
    const content = ["zahl();", start, "int zahl = 1;", end, "zahl++;"].join("\n");
    const files: readonly SearchableProjectFile[] = [{ path: "Main.java", content }];

    it("replaces only outside the region and marks the matches inside", () => {
      expect(searchProjectFiles(files, "zahl").matches.map((m) => m.isLocked)).toEqual([
        false,
        true,
        false,
      ]);

      const skippedFiles = [
        { path: "Main.java", matchCount: 1, reasonDe: "Gesperrter Bereich" },
      ];
      expect(previewProjectReplace(files, "zahl")).toMatchObject({
        totalMatches: 3,
        replaceableMatches: 2,
        skippedMatches: 1,
        affectedFiles: [{ path: "Main.java", matchCount: 2 }],
        skippedFiles,
      });

      const applied = applyProjectReplace(files, "zahl", "wert", { canReplace: true });
      expect(applied.updatedFiles[0]?.content).toBe(
        ["wert();", start, "int zahl = 1;", end, "wert++;"].join("\n"),
      );
      expect(applied.replacedCount).toBe(2);
      expect(applied.skippedFiles).toEqual(skippedFiles);
    });

    it.each(["oide:locked", "//", "int", "1;"])(
      "leaves the markers and the edges of the region alone when replacing %s",
      (query) => {
        const applied = applyProjectReplace(files, query, "frei", { canReplace: true });
        expect(applied.updatedFiles[0]?.content).toBe(content);
        expect(applied.replacedCount).toBe(0);
        expect(applied.changedFiles).toEqual([]);
      },
    );
  });

  it("undo keeps what someone else wrote after the replacement", () => {
    const applied = applyProjectReplace(SAMPLE_PROJECT, "summe", "gesamt", { canReplace: true });
    const edited = applied.updatedFiles.map((f) =>
      f.path === "Main.java" ? { ...f, content: `// Tipp der Lehrkraft\n${f.content}` } : f,
    );

    const undone = applyProjectReplaceUndo(edited, applied.undoSnapshot);
    expect(undone.updatedFiles[0]).toEqual(edited[0]);
    expect(undone.updatedFiles[1]).toEqual(SAMPLE_PROJECT[1]);
    expect(undone.restoredCount).toBe(1);
    expect(undone.skippedFiles).toEqual([
      { path: "Main.java", matchCount: 2, reasonDe: "Inzwischen geändert" },
    ]);
  });

  const replaceIn = (
    content: string,
    query: string,
    replacement: string,
    options: ProjectSearchOptions = {},
  ) =>
    applyProjectReplace([{ path: "a.txt", content }], query, replacement, {
      ...options,
      canReplace: true,
    }).updatedFiles[0]?.content;

  it("keeps match positions right next to letters that get longer in lower case", () => {
    expect(replaceIn("// İbrahim İ\nint zahl = 5;", "ZAHL", "wert")).toBe(
      "// İbrahim İ\nint wert = 5;",
    );
    expect(replaceIn("Hallo İBRAHIM!", "İbrahim", "Ada")).toBe("Hallo Ada!");
    expect(replaceIn("STRAẞE, ÄRGER", "straße", "Weg")).toBe("Weg, ÄRGER");
    expect(replaceIn("STRAẞE, ÄRGER", "ärger", "Ruhe")).toBe("STRAẞE, Ruhe");
  });

  it("knows no other letter than İ whose lower case has a different length", () => {
    const changing: string[] = [];
    for (let code = 0; code <= 0x10ffff; code += 1) {
      const ch = String.fromCodePoint(code);
      if (ch.toLowerCase().length !== ch.length) {
        changing.push(ch);
      }
    }
    expect(changing).toEqual(["İ"]);
  });

  it.each([
    ["café caf", "caf", "café X"],
    ["çzahl zahlé zahl", "zahl", "çzahl zahlé X"],
    ["başka ba", "ba", "başka X"],
    // Decomposed umlaut: "a" followed by a combining diaeresis.
    ["za\u0308hl za", "za", "za\u0308hl X"],
    // Letter outside the basic plane, on both sides.
    ["𝒳a a𝒳 a", "a", "𝒳a a𝒳 X"],
    ["überzahl zahl_1 zahl2 (zahl) 😀zahl😀", "zahl", "überzahl zahl_1 zahl2 (X) 😀X😀"],
  ])("replaces only whole words in %s", (content, query, expected) => {
    expect(replaceIn(content, query, "X", { wholeWord: true })).toBe(expected);
  });
});
