import { h, render, type ComponentChild } from "preact";
import { act } from "preact/test-utils";
import { describe, expect, it } from "vitest";
import type {
  CollabParticipant,
  JavaRunLimits,
  WorkspaceDetail,
  WorkspaceFile,
  WorkspaceSnapshotSummary,
} from "@oide/contracts";
import {
  applyUpdatedWebProjectFiles,
  beamerOptOutAfterEdit,
  buildPythonDataFiles,
  buildSearchableProjectFiles,
  classifySnapshotListHttpError,
  collabSyncStatusLabelDe,
  collabSyncStatusTone,
  mapWorkspaceSnapshotSummary,
  mergeWorkspaceJavaRunLimits,
  offsetToLineColumn,
  replaceBlockedReasonDe,
  resolveActiveDriverName,
  resolveWorkspaceJavaRunLimits,
  selectActiveJavaRunLimits,
  useWorkspaceJavaRunLimits,
} from "./ide-integration-helpers.js";

describe("beamerOptOutAfterEdit", () => {
  it("keeps the setting for separate web files and reads it from a stored project", () => {
    expect(beamerOptOutAfterEdit("web", "<h1></h1>", true)).toBe(true);
    expect(beamerOptOutAfterEdit("web", "<h1></h1>", false)).toBe(false);
    const stored = (showcaseOptOut: boolean) =>
      JSON.stringify({ schema: "oide.web.v1", meta: { showcaseOptOut } });
    expect(beamerOptOutAfterEdit("web", stored(true), false)).toBe(true);
    expect(beamerOptOutAfterEdit("web", stored(false), true)).toBe(false);
  });
});

describe("buildPythonDataFiles", () => {
  it("passes the JSON files that the grader would pass, without hidden ones", () => {
    const file = (path: string, hiddenFromStudents?: boolean): WorkspaceFile => ({
      id: path,
      path,
      content: `Inhalt von ${path}`,
      version: 1,
      contentSha256: "a".repeat(64),
      updatedAt: "2026-12-12T10:00:00.000Z",
      ...(hiddenFromStudents !== undefined ? { hiddenFromStudents } : {}),
    });
    expect(
      buildPythonDataFiles([
        file("main.py"),
        file("level.grid.json"),
        file("offen.json", false),
        file("geheim.grid.json", true),
        file("hidden_tests/welt.json"),
      ]),
    ).toEqual({
      "level.grid.json": "Inhalt von level.grid.json",
      "offen.json": "Inhalt von offen.json",
    });
  });
});

describe("resolveWorkspaceJavaRunLimits (#185)", () => {
  it("forwards normalized per-task Java run limits only for Java workspaces", () => {
    expect(resolveWorkspaceJavaRunLimits(null)).toBeUndefined();
    expect(resolveWorkspaceJavaRunLimits(undefined)).toBeUndefined();
    expect(resolveWorkspaceJavaRunLimits({ moduleKind: "java" })).toBeUndefined();
    expect(
      resolveWorkspaceJavaRunLimits({
        moduleKind: "python",
        javaRunLimits: { timeLimitMs: 30_000 },
      }),
    ).toBeUndefined();
    expect(
      resolveWorkspaceJavaRunLimits({
        moduleKind: "java",
        javaRunLimits: { stepBudget: 50_000, timeLimitMs: 25_000 },
      }),
    ).toEqual({ timeLimitMs: 25_000, stepBudget: 50_000 });
    expect(
      resolveWorkspaceJavaRunLimits({
        moduleKind: "java",
        javaRunLimits: {},
      }),
    ).toBeUndefined();
  });

  it("merges refreshed WorkspaceDetail javaRunLimits while preserving reference equality when unchanged", () => {
    const initial: JavaRunLimits = { timeLimitMs: 10_000, stepBudget: 50_000 };
    expect(
      mergeWorkspaceJavaRunLimits(initial, {
        moduleKind: "java",
        javaRunLimits: { timeLimitMs: 10_000, stepBudget: 50_000 },
      }),
    ).toBe(initial);

    const updated = mergeWorkspaceJavaRunLimits(initial, {
      moduleKind: "java",
      javaRunLimits: { timeLimitMs: 30_000, stepBudget: 200_000 },
    });
    expect(updated).toEqual({ timeLimitMs: 30_000, stepBudget: 200_000 });

    // Clearing custom limits on the server resets back to defaults (`undefined`).
    expect(
      mergeWorkspaceJavaRunLimits(updated, {
        moduleKind: "java",
      }),
    ).toBeUndefined();

    // Non-Java or null details never keep Java limits.
    expect(
      mergeWorkspaceJavaRunLimits(updated, {
        moduleKind: "python",
        javaRunLimits: { timeLimitMs: 30_000 },
      }),
    ).toBeUndefined();
    expect(mergeWorkspaceJavaRunLimits(updated, null)).toBeUndefined();
  });

  it("propagates refreshed javaRunLimits to JavaWorkspaceView props without replacing activeWorkspace", () => {
    const root = { childNodes: [], firstChild: null };
    const receivedLimits: (JavaRunLimits | undefined)[] = [];
    let activeWorkspace: Pick<WorkspaceDetail, "moduleKind" | "javaRunLimits"> | null = {
      moduleKind: "java",
      javaRunLimits: { timeLimitMs: 10_000, stepBudget: 50_000 },
    };
    const controls = {} as ReturnType<typeof useWorkspaceJavaRunLimits>;

    const JavaViewProbe = ({ runLimits }: { readonly runLimits?: JavaRunLimits }) => {
      receivedLimits.push(runLimits);
      return null;
    };

    const Host = () => {
      const state = useWorkspaceJavaRunLimits();
      Object.assign(controls, state);
      const effectiveLimits = selectActiveJavaRunLimits(activeWorkspace, state.limits);
      return h(JavaViewProbe, effectiveLimits !== undefined ? { runLimits: effectiveLimits } : {});
    };

    const show = (tree: ComponentChild) => render(tree, root as unknown as Element);

    try {
      act(() => {
        show(h(Host, null));
      });
      act(() => {
        controls.loadFromWorkspace(activeWorkspace);
      });
      expect(receivedLimits.at(-1)).toEqual({ timeLimitMs: 10_000, stepBudget: 50_000 });
      const loadedRef = receivedLimits.at(-1);

      // Unchanged refreshTaskFiles response keeps the exact same object reference.
      act(() => {
        controls.syncFromRefresh({
          moduleKind: "java",
          javaRunLimits: { timeLimitMs: 10_000, stepBudget: 50_000 },
        });
      });
      expect(receivedLimits.at(-1)).toBe(loadedRef);

      // Teacher raises limits in Cockpit / oide sync -> refreshTaskFiles delivers updated detail.
      act(() => {
        controls.syncFromRefresh({
          moduleKind: "java",
          javaRunLimits: { timeLimitMs: 45_000, stepBudget: 500_000 },
        });
      });
      expect(receivedLimits.at(-1)).toEqual({ timeLimitMs: 45_000, stepBudget: 500_000 });

      // Teacher resets assignment to default limits -> JavaView stops receiving custom overrides.
      act(() => {
        controls.syncFromRefresh({
          moduleKind: "java",
        });
      });
      expect(receivedLimits.at(-1)).toBeUndefined();

      // Re-apply limits, then leave workspace for free Java workshop -> must clear to undefined.
      act(() => {
        controls.syncFromRefresh({
          moduleKind: "java",
          javaRunLimits: { timeLimitMs: 25_000 },
        });
      });
      expect(receivedLimits.at(-1)).toEqual({ timeLimitMs: 25_000 });

      activeWorkspace = null;
      act(() => {
        controls.clear();
        show(h(Host, null));
      });
      expect(receivedLimits.at(-1)).toBeUndefined();
    } finally {
      act(() => {
        show(null);
      });
    }
  });
});

const SAMPLE_WEB_DOC = JSON.stringify(
  {
    schema: "oide.web.v1",
    entryHtml: "index.html",
    meta: { title: "Demo" },
    files: [
      { path: "index.html", mimeType: "text/html", content: "<h1>Hallo Welt</h1>" },
      { path: "style.css", mimeType: "text/css", content: "h1 { color: blue; }" },
      { path: "app.js", mimeType: "text/javascript", content: "console.log('Hallo');" },
    ],
  },
  null,
  2,
);

describe("ide-integration-helpers", () => {
  it("offers replacing only where the search sees the text that learners edit", () => {
    for (const kind of ["blocks", "automata", "struktogramm"] as const) {
      expect(replaceBlockedReasonDe(kind)).toContain("Ersetzen ausgeschaltet");
    }
    for (const kind of ["java", "python", "sql", "web"] as const) {
      expect(replaceBlockedReasonDe(kind)).toBeNull();
    }
  });

  describe("buildSearchableProjectFiles", () => {
    it("extracts individual files from a serialized oide.web.v1 document", () => {
      const files = buildSearchableProjectFiles({
        moduleKind: "web",
        source: SAMPLE_WEB_DOC,
        activeFilePath: "project.web.json",
        activeFileId: null,
        workspaceFiles: [],
        guestJavaFiles: [],
        isWorkspaceFrozen: false,
      });

      expect(files.map((f) => f.path)).toEqual(["index.html", "style.css", "app.js"]);
      expect(files[0]?.content).toBe("<h1>Hallo Welt</h1>");
      expect(files[0]?.readOnly).toBeUndefined();
    });

    it("marks web files readOnly when workspace is frozen", () => {
      const files = buildSearchableProjectFiles({
        moduleKind: "web",
        source: SAMPLE_WEB_DOC,
        activeFilePath: "project.web.json",
        activeFileId: "f1",
        workspaceFiles: [],
        guestJavaFiles: [],
        isWorkspaceFrozen: true,
      });

      expect(files.every((f) => f.readOnly === true)).toBe(true);
    });

    it("locks a damaged web project, so that replacing leaves it alone", () => {
      const file = (id: string, path: string, content: string): WorkspaceFile => ({
        id,
        path,
        content,
        version: 1,
        contentSha256: "a".repeat(64),
        updatedAt: "2026-12-12T10:00:00.000Z",
      });
      const damagedDocs = [
        SAMPLE_WEB_DOC.slice(0, -5),
        SAMPLE_WEB_DOC.replace('"entryHtml": "index.html"', '"entryHtml": "fehlt.html"'),
        SAMPLE_WEB_DOC.replaceAll('"index.html"', '"../index.html"'),
        SAMPLE_WEB_DOC.replace('"title": "Demo"', '"title": 42'),
        JSON.stringify({ ...JSON.parse(SAMPLE_WEB_DOC), files: [] }),
      ];
      for (const damaged of damagedDocs) {
        const files = buildSearchableProjectFiles({
          moduleKind: "web",
          source: damaged,
          activeFilePath: "project.web.json",
          activeFileId: "f1",
          workspaceFiles: [
            file("f1", "project.web.json", damaged),
            file("f2", "style.css", "h1 {}"),
          ],
          guestJavaFiles: [],
          isWorkspaceFrozen: false,
        });
        expect(files.map((f) => [f.path, f.isLocked === true])).toEqual([
          ["project.web.json", true],
          ["style.css", false],
        ]);
        expect(applyUpdatedWebProjectFiles(damaged, files)).toBeNull();

        const [draft] = buildSearchableProjectFiles({
          moduleKind: "web",
          source: damaged,
          activeFilePath: "project.web.json",
          activeFileId: null,
          workspaceFiles: [],
          guestJavaFiles: [],
          isWorkspaceFrozen: false,
        });
        expect(draft?.isLocked).toBe(true);
      }
    });

    it("merges unsaved RAM edits for the active workspace file and excludes hidden tests", () => {
      const wsFiles: readonly WorkspaceFile[] = [
        {
          id: "f1",
          path: "Main.java",
          content: "class Main { /* saved */ }",
          version: 2,
          contentSha256: "a".repeat(64),
          updatedAt: "2026-12-12T10:00:00.000Z",
          readOnly: false,
        },
        {
          id: "f2",
          path: "Helper.java",
          content: "class Helper {}",
          version: 1,
          contentSha256: "b".repeat(64),
          updatedAt: "2026-12-12T10:00:00.000Z",
          readOnly: true,
        },
        {
          id: "f3",
          path: "HiddenTest.java",
          content: "class HiddenTest {}",
          version: 1,
          contentSha256: "c".repeat(64),
          updatedAt: "2026-12-12T10:00:00.000Z",
          readOnly: true,
          hiddenFromStudents: true,
        },
      ];

      const files = buildSearchableProjectFiles({
        moduleKind: "java",
        source: "class Main { /* unsaved RAM edit */ }",
        activeFilePath: "Main.java",
        activeFileId: "f1",
        workspaceFiles: wsFiles,
        guestJavaFiles: [],
        isWorkspaceFrozen: false,
      });

      expect(files.map((f) => f.path)).toEqual(["Main.java", "Helper.java"]);
      expect(files[0]?.content).toBe("class Main { /* unsaved RAM edit */ }");
      expect(files[0]?.isLocked).toBeUndefined();
      expect(files[1]?.isLocked).toBe(true);
      expect(files[1]?.readOnly).toBe(true);
    });

    it("returns guest multi-file Java buffers with unsaved active source", () => {
      const files = buildSearchableProjectFiles({
        moduleKind: "java",
        source: "public class Node { int v = 42; }",
        activeFilePath: "Node.java",
        activeFileId: null,
        workspaceFiles: [],
        guestJavaFiles: [
          { id: 1, path: "Main.java", content: "public class Main {}" },
          { id: 2, path: "Node.java", content: "public class Node {}" },
        ],
        isWorkspaceFrozen: false,
      });

      expect(files).toHaveLength(2);
      expect(files[1]?.content).toBe("public class Node { int v = 42; }");
    });
  });

  describe("applyUpdatedWebProjectFiles", () => {
    it("re-serializes updated web files while preserving schema, entryHtml, meta, and mimeTypes", () => {
      const updated = applyUpdatedWebProjectFiles(SAMPLE_WEB_DOC, [
        { path: "index.html", content: "<h1>Servus Welt</h1>" },
        { path: "style.css", content: "h1 { color: green; }" },
        { path: "app.js", content: "console.log('Servus');" },
      ]);

      expect(updated).not.toBeNull();
      const parsed = JSON.parse(updated!) as {
        schema: string;
        entryHtml: string;
        meta: { title: string };
        files: Array<{ path: string; mimeType: string; content: string }>;
      };
      expect(parsed.schema).toBe("oide.web.v1");
      expect(parsed.entryHtml).toBe("index.html");
      expect(parsed.meta.title).toBe("Demo");
      expect(parsed.files[0]).toEqual({
        path: "index.html",
        mimeType: "text/html",
        content: "<h1>Servus Welt</h1>",
      });
      expect(parsed.files[1]?.mimeType).toBe("text/css");
    });

    it("returns null for non-web-doc sources", () => {
      expect(applyUpdatedWebProjectFiles("print('hi')", [])).toBeNull();
    });
  });

  describe("offsetToLineColumn", () => {
    it("computes 1-based line and column across newlines and clamps out-of-range offsets", () => {
      const text = "alpha\nbeta\ngamma";
      expect(offsetToLineColumn(text, 0)).toEqual({ line: 1, column: 1 });
      expect(offsetToLineColumn(text, 5)).toEqual({ line: 1, column: 6 });
      expect(offsetToLineColumn(text, 6)).toEqual({ line: 2, column: 1 });
      expect(offsetToLineColumn(text, 13)).toEqual({ line: 3, column: 3 });
      expect(offsetToLineColumn(text, -10)).toEqual({ line: 1, column: 1 });
      expect(offsetToLineColumn(text, 999)).toEqual({ line: 3, column: 6 });
    });
  });

  describe("collab helpers", () => {
    it("maps sync statuses to clear German labels", () => {
      expect(collabSyncStatusLabelDe("synced")).toBe("Synchron");
      expect(collabSyncStatusLabelDe("connected")).toBe("Verbunden");
      expect(collabSyncStatusLabelDe("reconnecting")).toBe("Verbinde neu…");
      expect(collabSyncStatusLabelDe("resyncing")).toBe("Gleiche ab…");
      expect(collabSyncStatusLabelDe("disconnected")).toBe("Getrennt");
      expect(collabSyncStatusLabelDe("refused")).toBe("Nicht gespeichert");
      expect(collabSyncStatusTone("synced")).toBe("ok");
      expect(collabSyncStatusTone("resyncing")).toBe("idle");
      for (const status of ["reconnecting", "refused", "disconnected"] as const) {
        expect(collabSyncStatusTone(status)).toBe("error");
      }
    });

    it("resolves active driver display name with teacher_guest fallback", () => {
      const participants: readonly CollabParticipant[] = [
        { userId: "u1", displayName: "Ada", role: "navigator", colorSlot: 0, joinedAt: "2026-12-12T10:00:00.000Z" },
        { userId: "u2", displayName: "Grace", role: "driver", colorSlot: 1, joinedAt: "2026-12-12T10:00:01.000Z" },
      ];
      expect(resolveActiveDriverName(participants)).toBe("Grace");

      const teacherOnly: readonly CollabParticipant[] = [
        { userId: "u1", displayName: "Ada", role: "navigator", colorSlot: 0, joinedAt: "2026-12-12T10:00:00.000Z" },
        { userId: "t1", displayName: "Frau Weber", role: "teacher_guest", colorSlot: 2, joinedAt: "2026-12-12T10:00:02.000Z" },
      ];
      expect(resolveActiveDriverName(teacherOnly)).toBe("Frau Weber");
    });
  });

  describe("snapshot history helpers", () => {
    it("classifies HTTP 403, 423, and 5xx errors cleanly", () => {
      expect(classifySnapshotListHttpError(403).state).toBe("forbidden");
      expect(classifySnapshotListHttpError(423).state).toBe("frozen");
      expect(classifySnapshotListHttpError(500).state).toBe("error");
    });

    it("maps WorkspaceSnapshotSummary to SnapshotSummaryItem with authoritative numeric ID", () => {
      const summary: WorkspaceSnapshotSummary = {
        id: "42",
        label: "Vor Umbau",
        kind: "exam_frozen",
        commitSha: "a".repeat(40),
        createdAt: "2026-12-12T10:00:00.000Z",
        fileCount: 3,
        changedFilePaths: ["Main.java"],
      };
      expect(mapWorkspaceSnapshotSummary(summary)).toEqual({
        id: "42",
        oid: "42",
        createdAt: "2026-12-12T10:00:00.000Z",
        refKind: "exam-frozen",
        labelDe: "Vor Umbau",
        fileCount: 3,
        changedFilePaths: ["Main.java"],
      });
    });
  });
});
