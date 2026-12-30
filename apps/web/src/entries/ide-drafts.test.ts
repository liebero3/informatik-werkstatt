import { describe, expect, it, vi } from "vitest";
import type {
  AssignmentSummary,
  CourseSummary,
  WorkspaceDetail,
  WorkspaceFile,
} from "@oide/contracts";
import { getDefaultWorkshopSpec } from "@oide/edu-modules/meta";
import {
  classifyFollowUpLevelFile,
  executeBlocksFollowUpHandoff,
  filterRemainingFollowUpUnsaved,
  findEditablePythonEntryFile,
  findPythonContinueFromAssignment,
  formatBlocksFollowUpFallbackNoticeDe,
  formatBlocksFollowUpFallbackReasonDe,
  isFollowUpEntryFileAlreadyEdited,
  isFollowUpWorkspaceAlreadyEdited,
  isFreeWorkshopDraftDirty,
  prepareBlocksPythonDraft,
  prepareParsonsJavaDraft,
  resolveActiveCourseAssignments,
  resolveFollowUpCourse,
  resolveNonCollidingJavaFileName,
  resolvePendingBlocksPythonHandoffAction,
  shouldShowBlocksReturnBanner,
  type BlocksReturnContext,
  type FreeWorkshopDraft,
} from "./ide.js";
import type { UnsavedText } from "./unsaved-text.js";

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

    // Case B: createLevelFile fails -> attaches warning directly to BlocksReturnContext (survives route change, R3-1)
    const editablePy: WorkspaceFile = { ...readOnlyPy, id: "f-py", readOnly: false };
    const returnCtxCreateSpy = vi.fn();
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
      onSetReturnContext: returnCtxCreateSpy,
      onWriteTransferredFiles: vi.fn(),
      onFlushWorkspace: vi.fn(async () => ({ ok: true })),
      onShowRoute: vi.fn(),
    });
    expect(failedCreateRes.ok).toBe(true);
    if (failedCreateRes.ok) {
      expect(failedCreateRes.warningDe).toContain("level.grid.json");
    }
    expect(returnCtxCreateSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        targetWorkspaceId: "ws-fail-level",
        warningDe: expect.stringContaining("level.grid.json"),
      }),
    );

    // Case C: Read-only differing level.grid.json -> kept untouched and warning attached to BlocksReturnContext
    const lockedLevel: WorkspaceFile = {
      id: "f-ro-level",
      path: "level.grid.json",
      content: '{"schema":"oide.gridworld.v1","cols":3,"rows":3}\n',
      version: 1,
      contentSha256: "d".repeat(64),
      updatedAt: "2026-12-30T07:00:00.000Z",
      readOnly: true,
    };
    const returnCtxRoSpy = vi.fn();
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
      onSetReturnContext: returnCtxRoSpy,
      onWriteTransferredFiles: writeRoSpy,
      onFlushWorkspace: vi.fn(async () => ({ ok: true })),
      onShowRoute: vi.fn(),
    });
    expect(roLevelRes.ok).toBe(true);
    if (roLevelRes.ok) {
      expect(roLevelRes.warningDe).toContain("schreibgeschützte");
    }
    expect(returnCtxRoSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        targetWorkspaceId: "ws-ro-level",
        warningDe: expect.stringContaining("schreibgeschützte"),
      }),
    );
    expect(writeRoSpy).toHaveBeenCalledWith("ws-ro-level", editablePy, undefined, bundle.mainPy, levelJson);
  });

  it("formats stage-accurate fallback notices (prompt vs cancelled vs opened) and detects missing course (R5-1 & R5-3)", () => {
    for (const reason of [
      "open_failed",
      "frozen",
      "network_error",
      "no_editable_python_file",
      "course_unavailable",
    ] as const) {
      const baseReason = formatBlocksFollowUpFallbackReasonDe("Labyrinth (Python)", reason);
      expect(baseReason).toContain("Labyrinth (Python)");
      expect(baseReason).not.toContain("wurde stattdessen");

      const promptMsg = formatBlocksFollowUpFallbackNoticeDe(baseReason, "prompt");
      expect(promptMsg).toContain("kannst dein Programm stattdessen");
      expect(promptMsg).not.toContain("wurde stattdessen");

      const cancelledMsg = formatBlocksFollowUpFallbackNoticeDe(baseReason, "cancelled");
      expect(cancelledMsg).toContain("Übergabe abgebrochen");
      expect(cancelledMsg).not.toContain("wurde stattdessen");

      const openedMsg = formatBlocksFollowUpFallbackNoticeDe(baseReason, "opened_free_draft");
      expect(openedMsg).toContain("wurde stattdessen als freier Python-Entwurf geöffnet");
    }

    // Missing course in `courses` must return an explicit fallback reason instead of silent fallback (R5-1)
    const missingCourse = resolveFollowUpCourse([], {
      courseId: "c-missing",
      title: "Labyrinth (Python)",
    });
    expect(missingCourse.ok).toBe(false);
    if (!missingCourse.ok) {
      expect(missingCourse.fallbackReasonDe).toContain("Labyrinth (Python)");
      expect(missingCourse.fallbackReasonDe).toContain("Kurs");
    }
    const existingCourse: CourseSummary = {
      id: "c-1",
      slug: "kl7-inf",
      title: "Informatik 7",
      schoolYear: "2026/27",
      role: "student",
      archived: false,
      updatedAt: "2026-12-30T07:00:00.000Z",
    };
    expect(
      resolveFollowUpCourse([existingCourse], { courseId: "c-1", title: "Labyrinth (Python)" }),
    ).toEqual({ ok: true, course: existingCourse });
  });

  it("detects offline dirtyJournal edits at version 1 and preserves unrelated unsaved files in follow-up handoff (R3-2)", async () => {
    const entryPy: WorkspaceFile = {
      id: "f-py",
      path: "main.py",
      content: "# starter\n",
      version: 1,
      contentSha256: "a".repeat(64),
      updatedAt: "2026-12-30T07:00:00.000Z",
    };
    const helperPy: WorkspaceFile = {
      id: "f-helper",
      path: "helper.py",
      content: "def hi():\n    pass\n",
      version: 1,
      contentSha256: "b".repeat(64),
      updatedAt: "2026-12-30T07:00:00.000Z",
    };
    const makeUnsaved = (fileId: string, path: string, content: string): UnsavedText => ({
      fileId,
      path,
      content,
      expectedVersion: 1,
      savedContent: "# starter\n",
      formerOrigins: [],
      typedAt: 1_700_000_000_000,
      isAnnounced: true,
    });

    const unsavedMain = makeUnsaved("f-py", "main.py", "print('meine lokale Arbeit')\n");
    const unsavedHelper = makeUnsaved("f-helper", "helper.py", "def hi():\n    return 42\n");
    const nextMainPy = "from werkstatt import Turtle\nt = Turtle()\n";

    // Even when server version === 1, an offline dirtyJournal entry for main.py flags alreadyEdited
    expect(isFollowUpEntryFileAlreadyEdited(entryPy, nextMainPy, [])).toBe(false);
    expect(isFollowUpEntryFileAlreadyEdited(entryPy, nextMainPy, [unsavedHelper])).toBe(false);
    expect(isFollowUpEntryFileAlreadyEdited(entryPy, nextMainPy, [unsavedMain])).toBe(true);
    expect(
      isFollowUpEntryFileAlreadyEdited(entryPy, "print('meine lokale Arbeit')\n", [unsavedMain]),
    ).toBe(false);

    // Filter drops overwritten entry file while preserving unsaved helper.py
    expect(
      filterRemainingFollowUpUnsaved([unsavedMain, unsavedHelper], new Set(["f-py"])),
    ).toEqual([unsavedHelper]);

    const onLoadedWorkspace = vi.fn();
    const res = await executeBlocksFollowUpHandoff({
      bundle: {
        entryFilePath: "main.py",
        mainPy: nextMainPy,
        dataFiles: {},
        files: [{ path: "main.py", content: nextMainPy }],
        titleDe: "Turtle",
        mode: "turtle",
        isExact: true,
        warnings: [],
      },
      followUp: {
        id: "a-py",
        courseId: "c-1",
        slug: "kl7-bridge/turtle-python",
        title: "Turtle (Python)",
        moduleKind: "python",
        preset: "practice",
        continueFromSlug: "kl7-bridge/turtle-bloecke",
        visibility: "visible",
      },
      course: {
        id: "c-1",
        slug: "kl7-inf",
        title: "Informatik 7",
        schoolYear: "2026/27",
        role: "student",
        archived: false,
        updatedAt: "2026-12-30T07:00:00.000Z",
      },
      openedWorkspace: {
        id: "ws-py",
        courseId: "c-1",
        assignmentId: "a-py",
        title: "Turtle (Python)",
        moduleKind: "python",
        preset: "practice",
        frozen: false,
        showcaseOptOut: false,
        updatedAt: "2026-12-30T07:00:00.000Z",
        files: [entryPy, helperPy],
      },
      unsaved: [unsavedMain, unsavedHelper],
      returnRoute: { kind: "assignment", courseSlug: "kl7-inf", assignmentSlug: "kl7-bridge/turtle-bloecke" },
      returnTitle: "Turtle (Blöcke)",
      isStillCurrent: () => true,
      createLevelFile: vi.fn(async () => undefined),
      onAppliedRouteKey: vi.fn(),
      onLoadedWorkspace,
      onSetReturnContext: vi.fn(),
      onWriteTransferredFiles: vi.fn(),
      onFlushWorkspace: vi.fn(async () => ({ ok: true })),
      onShowRoute: vi.fn(),
    });
    expect(res).toEqual({ ok: true });
    expect(onLoadedWorkspace.mock.calls[0]![3]).toEqual([unsavedHelper]);
  });

  it("scopes the Blocks return banner strictly to its target workspace and handoff guard (R3-3)", () => {
    const courseCtx: BlocksReturnContext = {
      route: { kind: "assignment", courseSlug: "kl7-inf", assignmentSlug: "kl7-bridge/labyrinth-bloecke" },
      title: "Labyrinth (Blöcke)",
      isCourseAssignment: true,
      targetWorkspaceId: "ws-py-followup",
    };
    const freeDraftCtx: BlocksReturnContext = {
      route: { kind: "workshop", moduleKind: "blocks" },
      title: "Buntes Sechseck",
      isCourseAssignment: false,
      targetWorkspaceId: null,
      warningDe: "Hinweis bleibt erhalten",
    };

    // Course follow-up banner shows ONLY inside its target Python workspace
    expect(shouldShowBlocksReturnBanner(courseCtx, "ws-py-followup", "python", true)).toBe(true);
    // Navigating to free Python workshop (activeWorkspaceId=null) must NOT leak the course banner
    expect(shouldShowBlocksReturnBanner(courseCtx, null, "python", true)).toBe(false);
    // Different workspace or different module must NOT show the banner
    expect(shouldShowBlocksReturnBanner(courseCtx, "ws-other", "python", true)).toBe(false);
    expect(shouldShowBlocksReturnBanner(courseCtx, "ws-py-followup", "blocks", true)).toBe(false);
    // Exam/watching guard hides both banner and hasTopBannerContent
    expect(shouldShowBlocksReturnBanner(courseCtx, "ws-py-followup", "python", false)).toBe(false);

    // Free draft handoff banner shows in free Python workshop (activeWorkspaceId=null) and stays hidden elsewhere
    expect(shouldShowBlocksReturnBanner(freeDraftCtx, null, "python", true)).toBe(true);
    expect(shouldShowBlocksReturnBanner(freeDraftCtx, "ws-py-followup", "python", true)).toBe(false);
    expect(shouldShowBlocksReturnBanner(freeDraftCtx, null, "python", false)).toBe(false);
    expect(shouldShowBlocksReturnBanner(null, null, "python", true)).toBe(false);
  });

  it("resolves course assignments strictly for the active user and open workspace's courseId even when drawer drifts or account switches (R4-2 & R6-1)", () => {
    const courseA: readonly AssignmentSummary[] = [
      {
        id: "a-1",
        courseId: "c-a",
        slug: "kl7/bloecke",
        title: "Blöcke",
        moduleKind: "blocks",
        preset: "practice",
        visibility: "visible",
      },
      {
        id: "a-2",
        courseId: "c-a",
        slug: "kl7/python",
        title: "Python",
        moduleKind: "python",
        preset: "practice",
        continueFromSlug: "kl7/bloecke",
        visibility: "visible",
      },
    ];
    const courseB: readonly AssignmentSummary[] = [
      {
        id: "b-1",
        courseId: "c-b",
        slug: "kl8/anderer-kurs",
        title: "Anderer Kurs",
        moduleKind: "python",
        preset: "practice",
        visibility: "visible",
      },
    ];

    // Drawer switched to c-b, but workspace cache holds c-a for the same user -> still resolves c-a follow-up
    const resolvedFromCache = resolveActiveCourseAssignments(
      "user-a",
      "c-a",
      { userId: "user-a", courseId: "c-a", assignments: courseA },
      "c-b",
      courseB,
    );
    expect(findPythonContinueFromAssignment(resolvedFromCache, "a-1")?.id).toBe("a-2");

    // Direct account switch (user-a -> user-b) for the EXACT SAME courseId must NEVER reuse user-a's cached assignments (R6-1)
    expect(
      resolveActiveCourseAssignments(
        "user-b",
        "c-a",
        { userId: "user-a", courseId: "c-a", assignments: courseA },
        "c-b",
        courseB,
      ),
    ).toEqual([]);
    expect(
      resolveActiveCourseAssignments(
        undefined,
        "c-a",
        { userId: "user-a", courseId: "c-a", assignments: courseA },
        "c-a",
        courseA,
      ),
    ).toEqual([]);

    // Drawer matches target courseId when cache is empty (same user)
    const resolvedFromDrawer = resolveActiveCourseAssignments(
      "user-a",
      "c-a",
      null,
      "c-a",
      courseA,
    );
    expect(findPythonContinueFromAssignment(resolvedFromDrawer, "a-1")?.id).toBe("a-2");

    // Neither cache nor drawer matches target courseId -> returns empty (never leaks foreign course)
    expect(resolveActiveCourseAssignments("user-a", "c-a", null, "c-b", courseB)).toEqual([]);
    expect(
      resolveActiveCourseAssignments(
        "user-a",
        undefined,
        { userId: "user-a", courseId: "c-a", assignments: courseA },
        "c-a",
        courseA,
      ),
    ).toEqual([]);
  });

  it("detects learner edits on editable level.grid.json (server version > 1 or offline dirtyJournal) before follow-up overwrite (R4-4)", () => {
    const entryPy: WorkspaceFile = {
      id: "f-py",
      path: "main.py",
      content: "# starter\n",
      version: 1,
      contentSha256: "a".repeat(64),
      updatedAt: "2026-12-30T07:00:00.000Z",
    };
    const nextLevelJson = '{"schema":"oide.gridworld.v1","cols":5,"rows":5}\n';
    const bundle = {
      mainPy: 'from werkstatt import GridWorld\nworld = GridWorld.load("level.grid.json")\n',
      dataFiles: { "level.grid.json": nextLevelJson },
    };

    // Case 1: main.py is version 1, editable level.grid.json has server version 2 with learner edits
    const editedServerLevel: WorkspaceFile = {
      id: "f-level",
      path: "level.grid.json",
      content: '{"schema":"oide.gridworld.v1","cols":7,"rows":7}\n',
      version: 2,
      contentSha256: "b".repeat(64),
      updatedAt: "2026-12-30T07:00:00.000Z",
    };
    expect(
      isFollowUpWorkspaceAlreadyEdited([entryPy, editedServerLevel], entryPy, bundle, []),
    ).toBe(true);

    // Case 2: main.py and level.grid.json are version 1, but dirtyJournal has unsaved level edits
    const starterLevel: WorkspaceFile = { ...editedServerLevel, version: 1 };
    const unsavedLevel: UnsavedText = {
      fileId: "f-level",
      path: "level.grid.json",
      content: '{"schema":"oide.gridworld.v1","cols":9,"rows":9}\n',
      expectedVersion: 1,
      savedContent: starterLevel.content,
      formerOrigins: [],
      typedAt: 1_700_000_000_000,
      isAnnounced: true,
    };
    expect(
      isFollowUpWorkspaceAlreadyEdited([entryPy, starterLevel], entryPy, bundle, []),
    ).toBe(false);
    expect(
      isFollowUpWorkspaceAlreadyEdited([entryPy, starterLevel], entryPy, bundle, [unsavedLevel]),
    ).toBe(true);

    // Case 3: read-only level.grid.json is never overwritten, so version 2 does not trigger conflict
    const readOnlyLevel: WorkspaceFile = { ...editedServerLevel, readOnly: true };
    expect(
      isFollowUpWorkspaceAlreadyEdited([entryPy, readOnlyLevel], entryPy, bundle, []),
    ).toBe(false);

    // Case 4: hiddenFromStudents level.grid.json is classified consistently and never overwritten (R5-2)
    const hiddenLevel: WorkspaceFile = { ...editedServerLevel, hiddenFromStudents: true };
    expect(classifyFollowUpLevelFile([entryPy, hiddenLevel])).toEqual({
      kind: "hidden",
      file: hiddenLevel,
    });
    expect(
      isFollowUpWorkspaceAlreadyEdited([entryPy, hiddenLevel], entryPy, bundle, []),
    ).toBe(false);
  });

  it("never overwrites or recreates a hiddenFromStudents level.grid.json in executeBlocksFollowUpHandoff (R5-2)", async () => {
    const editablePy: WorkspaceFile = {
      id: "f-py",
      path: "main.py",
      content: "# starter\n",
      version: 1,
      contentSha256: "a".repeat(64),
      updatedAt: "2026-12-30T07:00:00.000Z",
    };
    const hiddenLevel: WorkspaceFile = {
      id: "f-hidden-level",
      path: "level.grid.json",
      content: '{"schema":"oide.gridworld.v1","cols":3,"rows":3}\n',
      version: 1,
      contentSha256: "d".repeat(64),
      updatedAt: "2026-12-30T07:00:00.000Z",
      hiddenFromStudents: true,
    };
    const levelJson = '{"schema":"oide.gridworld.v1","cols":5,"rows":5}\n';
    const mainPy = 'from werkstatt import GridWorld\nworld = GridWorld.load("level.grid.json")\n';

    const createSpy = vi.fn(async () => undefined);
    const writeSpy = vi.fn();
    const returnCtxSpy = vi.fn();
    const res = await executeBlocksFollowUpHandoff({
      bundle: {
        entryFilePath: "main.py",
        mainPy,
        dataFiles: { "level.grid.json": levelJson },
        files: [
          { path: "main.py", content: mainPy },
          { path: "level.grid.json", content: levelJson },
        ],
        titleDe: "Labyrinth",
        mode: "grid",
        isExact: true,
        warnings: [],
      },
      followUp: {
        id: "a-py",
        courseId: "c-1",
        slug: "kl7-bridge/labyrinth-python",
        title: "Labyrinth (Python)",
        moduleKind: "python",
        preset: "practice",
        continueFromSlug: "kl7-bridge/labyrinth-bloecke",
        visibility: "visible",
      },
      course: {
        id: "c-1",
        slug: "kl7-inf",
        title: "Informatik 7",
        schoolYear: "2026/27",
        role: "student",
        archived: false,
        updatedAt: "2026-12-30T07:00:00.000Z",
      },
      openedWorkspace: {
        id: "ws-hidden-level",
        courseId: "c-1",
        assignmentId: "a-py",
        title: "Labyrinth (Python)",
        moduleKind: "python",
        preset: "practice",
        frozen: false,
        showcaseOptOut: false,
        updatedAt: "2026-12-30T07:00:00.000Z",
        files: [editablePy, hiddenLevel],
      },
      returnRoute: { kind: "assignment", courseSlug: "kl7-inf", assignmentSlug: "kl7-bridge/labyrinth-bloecke" },
      returnTitle: "Labyrinth (Blöcke)",
      isStillCurrent: () => true,
      createLevelFile: createSpy,
      onAppliedRouteKey: vi.fn(),
      onLoadedWorkspace: vi.fn(),
      onSetReturnContext: returnCtxSpy,
      onWriteTransferredFiles: writeSpy,
      onFlushWorkspace: vi.fn(async () => ({ ok: true })),
      onShowRoute: vi.fn(),
    });

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.warningDe).toContain("versteckte");
    }
    expect(createSpy).not.toHaveBeenCalled();
    expect(writeSpy).toHaveBeenCalledWith("ws-hidden-level", editablePy, undefined, mainPy, levelJson);
    expect(returnCtxSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        targetWorkspaceId: "ws-hidden-level",
        warningDe: expect.stringContaining("versteckte"),
      }),
    );
  });
});
