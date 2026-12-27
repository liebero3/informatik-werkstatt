import { describe, expect, it } from "vitest";
import { resolveJavaFileBarActions, type JavaFileBarItem } from "./java-file-controls.js";

describe("Java multi-file bar actions & touch-safe separation (#129)", () => {
  const twelveLongFiles: readonly JavaFileBarItem[] = Array.from({ length: 12 }, (_, idx) => ({
    id: idx + 1,
    path: `SchuelerVerwaltungsKlasseNummer${String(idx + 1).padStart(2, "0")}.java`,
    isLocked: idx === 0,
  }));

  it("enables the direct file-picker menu for multi-file projects (e.g. 12 long filenames)", () => {
    const state = resolveJavaFileBarActions({
      projectFiles: twelveLongFiles,
      activeFilePath: twelveLongFiles[11]!.path,
      readOnly: false,
      examMode: false,
      hasCreateHandler: true,
      hasRenameHandler: true,
      hasDeleteHandler: true,
    });

    expect(state.showFilePicker).toBe(true);
    expect(state.activeFile?.path).toBe("SchuelerVerwaltungsKlasseNummer12.java");
    expect(state.canCreate).toBe(true);
    expect(state.canRename).toBe(true);
    expect(state.canDelete).toBe(true);
  });

  it("blocks rename and delete when the active file is locked", () => {
    const state = resolveJavaFileBarActions({
      projectFiles: twelveLongFiles,
      activeFilePath: twelveLongFiles[0]!.path,
      readOnly: false,
      examMode: false,
      hasCreateHandler: true,
      hasRenameHandler: true,
      hasDeleteHandler: true,
    });

    expect(state.showFilePicker).toBe(true);
    expect(state.activeFile?.isLocked).toBe(true);
    expect(state.canRename).toBe(false);
    expect(state.canDelete).toBe(false);
    expect(state.canCreate).toBe(true);
  });

  it("hides file-picker and blocks delete when only one file exists", () => {
    const state = resolveJavaFileBarActions({
      projectFiles: [{ id: 1, path: "Main.java" }],
      activeFilePath: "Main.java",
      readOnly: false,
      examMode: false,
      hasCreateHandler: true,
      hasRenameHandler: true,
      hasDeleteHandler: true,
    });

    expect(state.showFilePicker).toBe(false);
    expect(state.canCreate).toBe(true);
    expect(state.canRename).toBe(true);
    expect(state.canDelete).toBe(false);
  });

  it("blocks deleting the last file that is not locked", () => {
    const resolve = (projectFiles: readonly JavaFileBarItem[]) =>
      resolveJavaFileBarActions({
        projectFiles,
        activeFilePath: "Queue.java",
        readOnly: false,
        examMode: false,
        hasCreateHandler: true,
        hasRenameHandler: true,
        hasDeleteHandler: true,
      }).canDelete;
    const own = { id: 1, path: "Queue.java" };
    const given = { id: 2, path: "QueueTest.java", isLocked: true };

    expect(resolve([own, given])).toBe(false);
    expect(resolve([own, given, { id: 3, path: "Knoten.java" }])).toBe(true);
  });

  it("disables all mutating file actions in readOnly or examMode while preserving navigation", () => {
    for (const flags of [
      { readOnly: true, examMode: false },
      { readOnly: false, examMode: true },
    ]) {
      const state = resolveJavaFileBarActions({
        projectFiles: twelveLongFiles,
        activeFilePath: twelveLongFiles[5]!.path,
        readOnly: flags.readOnly,
        examMode: flags.examMode,
        hasCreateHandler: true,
        hasRenameHandler: true,
        hasDeleteHandler: true,
      });

      expect(state.showFilePicker).toBe(true);
      expect(state.canCreate).toBe(false);
      expect(state.canRename).toBe(false);
      expect(state.canDelete).toBe(false);
    }
  });
});
