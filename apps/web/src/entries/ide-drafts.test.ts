import { describe, expect, it } from "vitest";
import type { AssignmentSummary } from "@oide/contracts";
import { getDefaultWorkshopSpec } from "@oide/edu-modules/meta";
import {
  findPythonContinueFromAssignment,
  isFreeWorkshopDraftDirty,
  prepareBlocksPythonDraft,
  prepareParsonsJavaDraft,
  resolveNonCollidingJavaFileName,
  type FreeWorkshopDraft,
} from "./ide.js";

describe("ide free-workshop drafts (#96)", () => {
  it("detects clean vs dirty state for Java single-file and multi-file drafts", () => {
    const javaSpec = getDefaultWorkshopSpec("java");
    const cleanFiles = [
      { id: 1, path: javaSpec.filePath, content: javaSpec.source },
    ];
    expect(
      isFreeWorkshopDraftDirty("java", javaSpec.source, cleanFiles, javaSpec.filePath),
    ).toBe(false);

    const editedSource = `${javaSpec.source}\n// user edit`;
    expect(
      isFreeWorkshopDraftDirty(
        "java",
        editedSource,
        [{ id: 1, path: javaSpec.filePath, content: editedSource }],
        javaSpec.filePath,
      ),
    ).toBe(true);

    const multiFiles = [
      ...cleanFiles,
      { id: 2, path: "Helper.java", content: "public class Helper {}\n" },
    ];
    expect(
      isFreeWorkshopDraftDirty("java", javaSpec.source, multiFiles, javaSpec.filePath),
    ).toBe(true);
  });

  it("detects clean vs dirty state for non-Java free workshops (web, python, sql)", () => {
    const webSpec = getDefaultWorkshopSpec("web");
    expect(isFreeWorkshopDraftDirty("web", webSpec.source, [], webSpec.filePath)).toBe(false);
    expect(
      isFreeWorkshopDraftDirty("web", "<h1>My page</h1>", [], webSpec.filePath),
    ).toBe(true);

    const pySpec = getDefaultWorkshopSpec("python");
    expect(isFreeWorkshopDraftDirty("python", pySpec.source, [], pySpec.filePath)).toBe(false);
    expect(
      isFreeWorkshopDraftDirty("python", "print('edited')", [], pySpec.filePath),
    ).toBe(true);
  });
});

describe("ide Parsons-to-editor safe handoff (#98)", () => {
  it("resolves non-colliding Java file names cleanly", () => {
    expect(
      resolveNonCollidingJavaFileName(new Set(["Main.java"]), "QueueZaehler.java"),
    ).toBe("QueueZaehler.java");
    expect(
      resolveNonCollidingJavaFileName(
        new Set(["Main.java", "QueueZaehler.java"]),
        "QueueZaehler.java",
      ),
    ).toBe("QueueZaehler2.java");
    expect(
      resolveNonCollidingJavaFileName(
        new Set(["Main.java", "QueueZaehler.java", "QueueZaehler2.java"]),
        "QueueZaehler.java",
      ),
    ).toBe("QueueZaehler3.java");
  });

  it("prepares a standalone free Java draft in replace mode without mutating prior drafts", () => {
    const sampleCode = "  public int anzahlElemente(Queue<String> q) { return 0; }";
    const draft = prepareParsonsJavaDraft(undefined, sampleCode, "replace");

    expect(draft.dirty).toBe(true);
    expect(draft.activeFilePath).toBe("QueueZaehler.java");
    expect(draft.files).toHaveLength(1);
    expect(draft.files[0]?.path).toBe("QueueZaehler.java");
    expect(draft.source).toContain("public class QueueZaehler");
    expect(draft.source).toContain(sampleCode);
  });

  it("gives the file that replaces a draft a new id, so the editor starts it without old undo steps", () => {
    const first = prepareParsonsJavaDraft(undefined, "", "replace");
    const second = prepareParsonsJavaDraft(first, "", "replace");
    expect(new Set([1, first.files[0]?.id, second.files[0]?.id]).size).toBe(3);
  });

  it("preserves existing free Java files and avoids filename collision in add_file mode", () => {
    const existing: FreeWorkshopDraft = {
      source: "public class Main {}",
      files: [
        { id: 1, path: "Main.java", content: "public class Main {}" },
        { id: 2, path: "QueueZaehler.java", content: "public class QueueZaehler {}" },
      ],
      activeFilePath: "Main.java",
      dirty: true,
    };
    const next = prepareParsonsJavaDraft(existing, "  // solved", "add_file");

    expect(existing.files).toHaveLength(2);
    expect(next.files).toHaveLength(3);
    expect(next.activeFilePath).toBe("QueueZaehler2.java");
    expect(next.source).toContain("public class QueueZaehler2");
    expect(next.files[0]?.path).toBe("Main.java");
    expect(next.files[1]?.path).toBe("QueueZaehler.java");
    expect(next.files[2]?.path).toBe("QueueZaehler2.java");
    expect(new Set(next.files.map((file) => file.id)).size).toBe(3);
  });
});

describe("ide Blocks-to-Python one-way handoff (#161)", () => {
  it("prepares a standalone Python draft including level.grid.json in RAM for GridWorld", () => {
    const turtleDraft = prepareBlocksPythonDraft({
      entryFilePath: "main.py",
      mainPy: "from werkstatt import Turtle\nt = Turtle()\nt.forward(80)\n",
      dataFiles: {},
    });
    expect(turtleDraft.dirty).toBe(true);
    expect(turtleDraft.activeFilePath).toBe("main.py");
    expect(turtleDraft.dataFiles).toBeUndefined();

    const levelJson = '{"schema":"oide.gridworld.v1","cols":3,"rows":3,"cells":["S.G","...","..."]}';
    const gridDraft = prepareBlocksPythonDraft({
      entryFilePath: "main.py",
      mainPy: 'from werkstatt import GridWorld\nworld = GridWorld.load("level.grid.json")\n',
      dataFiles: { "level.grid.json": levelJson },
    });
    expect(gridDraft.dirty).toBe(true);
    expect(gridDraft.activeFilePath).toBe("main.py");
    expect(gridDraft.dataFiles).toEqual({ "level.grid.json": levelJson });

    const pySpec = getDefaultWorkshopSpec("python");
    expect(
      isFreeWorkshopDraftDirty("python", pySpec.source, [], pySpec.filePath, {
        "level.grid.json": levelJson,
      }),
    ).toBe(true);
  });

  it("resolves a matching Python follow-up assignment strictly by canonical continueFromSlug", () => {
    const blocksTask: AssignmentSummary = {
      id: "a-1",
      courseId: "c-1",
      slug: "kl7-bridge/labyrinth-bloecke",
      title: "Labyrinth (Blöcke)",
      moduleKind: "blocks",
      preset: "practice",
      visibility: "visible",
    };
    const archivedFollowUp: AssignmentSummary = {
      id: "a-2",
      courseId: "c-1",
      slug: "kl7-bridge/labyrinth-python-alt",
      title: "Labyrinth alt",
      moduleKind: "python",
      preset: "practice",
      continueFromSlug: blocksTask.slug,
      visibility: "archived",
    };
    const activeFollowUp: AssignmentSummary = {
      id: "a-3",
      courseId: "c-1",
      slug: "kl7-bridge/labyrinth-python",
      title: "Labyrinth (Python)",
      moduleKind: "python",
      preset: "practice",
      continueFromSlug: blocksTask.slug,
      visibility: "visible",
      startable: true,
    };
    const javaFollowUp: AssignmentSummary = {
      id: "a-4",
      courseId: "c-1",
      slug: "kl7-bridge/labyrinth-java",
      title: "Labyrinth (Java)",
      moduleKind: "java",
      preset: "practice",
      continueFromSlug: blocksTask.slug,
      visibility: "visible",
    };

    const list = [blocksTask, archivedFollowUp, javaFollowUp, activeFollowUp];
    expect(findPythonContinueFromAssignment(list, "a-1")?.id).toBe("a-3");
    expect(findPythonContinueFromAssignment(list, "a-3")).toBeUndefined();
    expect(findPythonContinueFromAssignment(list, undefined)).toBeUndefined();
  });
});
