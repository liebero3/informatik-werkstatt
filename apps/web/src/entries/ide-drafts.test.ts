import { describe, expect, it, vi } from "vitest";
import type {
  AssignmentSummary,
  CourseSummary,
  WorkspaceDetail,
  WorkspaceFile,
} from "@oide/contracts";
import { getDefaultWorkshopSpec } from "@oide/edu-modules/meta";
import {
  executeBlocksFollowUpHandoff,
  findEditablePythonEntryFile,
  findPythonContinueFromAssignment,
  isFreeWorkshopDraftDirty,
  prepareBlocksPythonDraft,
  prepareParsonsJavaDraft,
  resolveNonCollidingJavaFileName,
  resolvePendingBlocksPythonHandoffAction,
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

  it("resolves a matching Python follow-up assignment strictly by canonical continueFromSlug and guards exam/visibility/course (R1-4)", () => {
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
    const examFollowUp: AssignmentSummary = {
      id: "a-exam",
      courseId: "c-1",
      slug: "kl7-bridge/labyrinth-python-klausur",
      title: "Labyrinth (Klausur)",
      moduleKind: "python",
      preset: "exam",
      continueFromSlug: blocksTask.slug,
      visibility: "visible",
    };
    const draftFollowUp: AssignmentSummary = {
      id: "a-draft",
      courseId: "c-1",
      slug: "kl7-bridge/labyrinth-python-entwurf",
      title: "Labyrinth (Entwurf)",
      moduleKind: "python",
      preset: "practice",
      continueFromSlug: blocksTask.slug,
      visibility: "draft",
    };
    const lockedFollowUp: AssignmentSummary = {
      id: "a-locked",
      courseId: "c-1",
      slug: "kl7-bridge/labyrinth-python-gesperrt",
      title: "Labyrinth (Gesperrt)",
      moduleKind: "python",
      preset: "practice",
      continueFromSlug: blocksTask.slug,
      visibility: "locked",
    };
    const foreignCourseFollowUp: AssignmentSummary = {
      id: "a-foreign",
      courseId: "c-other",
      slug: "kl7-bridge/labyrinth-python-fremd",
      title: "Labyrinth (Anderer Kurs)",
      moduleKind: "python",
      preset: "practice",
      continueFromSlug: blocksTask.slug,
      visibility: "visible",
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

    const blockedOnly = [
      blocksTask,
      archivedFollowUp,
      examFollowUp,
      draftFollowUp,
      lockedFollowUp,
      foreignCourseFollowUp,
      javaFollowUp,
    ];
    expect(findPythonContinueFromAssignment(blockedOnly, "a-1")).toBeUndefined();

    const list = [...blockedOnly, activeFollowUp];
    expect(findPythonContinueFromAssignment(list, "a-1")?.id).toBe("a-3");
    expect(findPythonContinueFromAssignment(list, "a-3")).toBeUndefined();
    expect(findPythonContinueFromAssignment(list, undefined)).toBeUndefined();
  });

  it("hands off to a continueFromSlug Python follow-up via showRoute without losing code on flush failure and guards stale workspaces (R1-1)", async () => {
    const course: CourseSummary = {
      id: "c-1",
      slug: "kl7-inf",
      title: "Informatik 7",
      schoolYear: "2026/27",
      role: "student",
      archived: false,
      updatedAt: "2026-12-30T07:00:00.000Z",
    };
    const followUp: AssignmentSummary = {
      id: "a-py",
      courseId: "c-1",
      slug: "kl7-bridge/labyrinth-python",
      title: "Labyrinth (Python)",
      moduleKind: "python",
      preset: "practice",
      continueFromSlug: "kl7-bridge/labyrinth-bloecke",
      visibility: "visible",
    };
    const starterPy: WorkspaceFile = {
      id: "f-py",
      path: "main.py",
      content: "# starter\n",
      version: 1,
      contentSha256: "a".repeat(64),
      updatedAt: "2026-12-30T07:00:00.000Z",
    };
    const openedWorkspace: WorkspaceDetail = {
      id: "ws-py",
      courseId: "c-1",
      assignmentId: "a-py",
      title: followUp.title,
      moduleKind: "python",
      preset: "practice",
      frozen: false,
      showcaseOptOut: false,
      updatedAt: "2026-12-30T07:00:00.000Z",
      files: [starterPy],
    };
    const levelJson = '{"schema":"oide.gridworld.v1"}\n';
    const bundle = {
      entryFilePath: "main.py" as const,
      mainPy: 'from werkstatt import GridWorld\nworld = GridWorld.load("level.grid.json")\n',
      dataFiles: { "level.grid.json": levelJson },
      files: [
        { path: "main.py", content: 'from werkstatt import GridWorld\nworld = GridWorld.load("level.grid.json")\n' },
        { path: "level.grid.json", content: levelJson },
      ],
      titleDe: "Labyrinth",
      mode: "grid" as const,
      isExact: true,
      warnings: [],
    };

    const createdLevel: WorkspaceFile = {
      id: "f-level",
      path: "level.grid.json",
      content: levelJson,
      version: 1,
      contentSha256: "b".repeat(64),
      updatedAt: "2026-12-30T07:00:01.000Z",
    };
    const onAppliedRouteKey = vi.fn();
    const onLoadedWorkspace = vi.fn();
    const onSetReturnContext = vi.fn();
    const onWriteTransferredFiles = vi.fn();
    const onShowRoute = vi.fn();

    // Even when flushing the newly loaded follow-up workspace rejects (transient network error),
    // the handoff switches directly via onShowRoute and preserves the transferred Python code.
    const ok = await executeBlocksFollowUpHandoff({
      bundle,
      followUp,
      course,
      openedWorkspace,
      returnRoute: { kind: "assignment", courseSlug: "kl7-inf", assignmentSlug: "kl7-bridge/labyrinth-bloecke" },
      returnTitle: "Labyrinth (Blöcke)",
      isStillCurrent: () => true,
      createLevelFile: vi.fn(async () => createdLevel),
      onAppliedRouteKey,
      onLoadedWorkspace,
      onSetReturnContext,
      onWriteTransferredFiles,
      onFlushWorkspace: vi.fn(async () => {
        throw new Error("network down");
      }),
      onShowRoute,
    });

    expect(ok).toEqual({ ok: true });
    expect(onAppliedRouteKey).toHaveBeenCalledWith("assignment:kl7-inf:kl7-bridge/labyrinth-python");
    expect(onLoadedWorkspace).toHaveBeenCalledTimes(1);
    const loadedArg = onLoadedWorkspace.mock.calls[0]![0] as WorkspaceDetail;
    expect(loadedArg.files.map((f) => f.path)).toEqual(["main.py", "level.grid.json"]);
    expect(onWriteTransferredFiles).toHaveBeenCalledWith(
      "ws-py",
      starterPy,
      undefined,
      bundle.mainPy,
      levelJson,
    );
    expect(onShowRoute).toHaveBeenCalledWith(
      { kind: "assignment", courseSlug: "kl7-inf", assignmentSlug: "kl7-bridge/labyrinth-python" },
      "push",
    );

    // Stale workspace check: if learner navigated away while creating level.grid.json, abort cleanly
    const staleLoaded = vi.fn();
    const staleShowRoute = vi.fn();
    let stillCurrent = true;
    const staleOk = await executeBlocksFollowUpHandoff({
      bundle,
      followUp,
      course,
      openedWorkspace,
      returnRoute: { kind: "assignment", courseSlug: "kl7-inf", assignmentSlug: "kl7-bridge/labyrinth-bloecke" },
      returnTitle: "Labyrinth (Blöcke)",
      isStillCurrent: () => stillCurrent,
      createLevelFile: async () => {
        stillCurrent = false;
        return createdLevel;
      },
      onAppliedRouteKey: vi.fn(),
      onLoadedWorkspace: staleLoaded,
      onSetReturnContext: vi.fn(),
      onWriteTransferredFiles: vi.fn(),
      onFlushWorkspace: vi.fn(async () => ({ ok: true })),
      onShowRoute: staleShowRoute,
    });
    expect(staleOk).toEqual({ ok: false, reason: "stale" });
    expect(staleLoaded).not.toHaveBeenCalled();
    expect(staleShowRoute).not.toHaveBeenCalled();
  });

  it("prompts before overwriting a dirty free Python draft when switching from followup_modified (R2-2)", () => {
    expect(
      resolvePendingBlocksPythonHandoffAction("followup_modified", "free_draft", true),
    ).toEqual({ kind: "prompt_free_draft_dirty" });
    expect(
      resolvePendingBlocksPythonHandoffAction("followup_modified", "free_draft", false),
    ).toEqual({ kind: "run_free_draft" });
    expect(
      resolvePendingBlocksPythonHandoffAction("free_draft_dirty", "free_draft", true),
    ).toEqual({ kind: "run_free_draft" });
    expect(
      resolvePendingBlocksPythonHandoffAction("followup_modified", "followup", true),
    ).toEqual({ kind: "run_followup" });
  });

  it("never overwrites level.grid.json/notes when no editable .py exists and surfaces level-file warnings (R2-3)", async () => {
    const course: CourseSummary = {
      id: "c-1",
      slug: "kl7-inf",
      title: "Informatik 7",
      schoolYear: "2026/27",
      role: "student",
      archived: false,
      updatedAt: "2026-12-30T07:00:00.000Z",
    };
    const followUp: AssignmentSummary = {
      id: "a-py",
      courseId: "c-1",
      slug: "kl7-bridge/labyrinth-python",
      title: "Labyrinth (Python)",
      moduleKind: "python",
      preset: "practice",
      continueFromSlug: "kl7-bridge/labyrinth-bloecke",
      visibility: "visible",
    };
    const levelJson = '{"schema":"oide.gridworld.v1","cols":5,"rows":5}\n';
    const bundle = {
      entryFilePath: "main.py" as const,
      mainPy: 'from werkstatt import GridWorld\nworld = GridWorld.load("level.grid.json")\n',
      dataFiles: { "level.grid.json": levelJson },
      files: [
        { path: "main.py", content: 'from werkstatt import GridWorld\nworld = GridWorld.load("level.grid.json")\n' },
        { path: "level.grid.json", content: levelJson },
      ],
      titleDe: "Labyrinth",
      mode: "grid" as const,
      isExact: true,
      warnings: [],
    };

    // Case A: Only a read-only main.py + an editable note -> must NOT create level.grid.json or overwrite note
    const readOnlyPy: WorkspaceFile = {
      id: "f-ro-py",
      path: "main.py",
      content: "# locked\n",
      version: 1,
      contentSha256: "a".repeat(64),
      updatedAt: "2026-12-30T07:00:00.000Z",
      readOnly: true,
    };
    const noteFile: WorkspaceFile = {
      id: "f-note",
      path: "hinweise.txt",
      content: "Notizen",
      version: 1,
      contentSha256: "c".repeat(64),
      updatedAt: "2026-12-30T07:00:00.000Z",
    };
    expect(findEditablePythonEntryFile([readOnlyPy, noteFile])).toBeUndefined();

    const createSpy = vi.fn(async () => undefined);
    const writeSpy = vi.fn();
    const noPyResult = await executeBlocksFollowUpHandoff({
      bundle,
      followUp,
      course,
      openedWorkspace: {
        id: "ws-nopy",
        courseId: "c-1",
        assignmentId: "a-py",
        title: followUp.title,
        moduleKind: "python",
        preset: "practice",
        frozen: false,
        showcaseOptOut: false,
        updatedAt: "2026-12-30T07:00:00.000Z",
        files: [readOnlyPy, noteFile],
      },
      returnRoute: { kind: "assignment", courseSlug: "kl7-inf", assignmentSlug: "kl7-bridge/labyrinth-bloecke" },
      returnTitle: "Labyrinth (Blöcke)",
      isStillCurrent: () => true,
      createLevelFile: createSpy,
      onAppliedRouteKey: vi.fn(),
      onLoadedWorkspace: vi.fn(),
      onSetReturnContext: vi.fn(),
      onWriteTransferredFiles: writeSpy,
      onFlushWorkspace: vi.fn(async () => ({ ok: true })),
      onShowRoute: vi.fn(),
    });
    expect(noPyResult).toEqual({ ok: false, reason: "no_editable_python_file" });
    expect(createSpy).not.toHaveBeenCalled();
    expect(writeSpy).not.toHaveBeenCalled();

    // Case B: createLevelFile fails -> surfaces a clear warning instead of failing silently
    const editablePy: WorkspaceFile = { ...readOnlyPy, id: "f-py", readOnly: false };
    const warnCreateSpy = vi.fn();
    const failedCreateRes = await executeBlocksFollowUpHandoff({
      bundle,
      followUp,
      course,
      openedWorkspace: {
        id: "ws-fail-level",
        courseId: "c-1",
        assignmentId: "a-py",
        title: followUp.title,
        moduleKind: "python",
        preset: "practice",
        frozen: false,
        showcaseOptOut: false,
        updatedAt: "2026-12-30T07:00:00.000Z",
        files: [editablePy],
      },
      returnRoute: { kind: "assignment", courseSlug: "kl7-inf", assignmentSlug: "kl7-bridge/labyrinth-bloecke" },
      returnTitle: "Labyrinth (Blöcke)",
      isStillCurrent: () => true,
      createLevelFile: vi.fn(async () => undefined),
      onAppliedRouteKey: vi.fn(),
      onLoadedWorkspace: vi.fn(),
      onSetReturnContext: vi.fn(),
      onWriteTransferredFiles: vi.fn(),
      onFlushWorkspace: vi.fn(async () => ({ ok: true })),
      onShowRoute: vi.fn(),
      onWarning: warnCreateSpy,
    });
    expect(failedCreateRes.ok).toBe(true);
    if (failedCreateRes.ok) {
      expect(failedCreateRes.warningDe).toContain("level.grid.json");
    }
    expect(warnCreateSpy).toHaveBeenCalledTimes(1);

    // Case C: Read-only differing level.grid.json -> kept untouched and learner is warned
    const lockedLevel: WorkspaceFile = {
      id: "f-ro-level",
      path: "level.grid.json",
      content: '{"schema":"oide.gridworld.v1","cols":3,"rows":3}\n',
      version: 1,
      contentSha256: "d".repeat(64),
      updatedAt: "2026-12-30T07:00:00.000Z",
      readOnly: true,
    };
    const warnReadOnlySpy = vi.fn();
    const writeRoSpy = vi.fn();
    const roLevelRes = await executeBlocksFollowUpHandoff({
      bundle,
      followUp,
      course,
      openedWorkspace: {
        id: "ws-ro-level",
        courseId: "c-1",
        assignmentId: "a-py",
        title: followUp.title,
        moduleKind: "python",
        preset: "practice",
        frozen: false,
        showcaseOptOut: false,
        updatedAt: "2026-12-30T07:00:00.000Z",
        files: [editablePy, lockedLevel],
      },
      returnRoute: { kind: "assignment", courseSlug: "kl7-inf", assignmentSlug: "kl7-bridge/labyrinth-bloecke" },
      returnTitle: "Labyrinth (Blöcke)",
      isStillCurrent: () => true,
      createLevelFile: vi.fn(async () => undefined),
      onAppliedRouteKey: vi.fn(),
      onLoadedWorkspace: vi.fn(),
      onSetReturnContext: vi.fn(),
      onWriteTransferredFiles: writeRoSpy,
      onFlushWorkspace: vi.fn(async () => ({ ok: true })),
      onShowRoute: vi.fn(),
      onWarning: warnReadOnlySpy,
    });
    expect(roLevelRes.ok).toBe(true);
    if (roLevelRes.ok) {
      expect(roLevelRes.warningDe).toContain("schreibgeschützte");
    }
    expect(warnReadOnlySpy).toHaveBeenCalledTimes(1);
    expect(writeRoSpy).toHaveBeenCalledWith("ws-ro-level", editablePy, undefined, bundle.mainPy, levelJson);
  });
});
