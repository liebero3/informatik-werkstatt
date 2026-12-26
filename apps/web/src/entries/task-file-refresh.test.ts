import { describe, expect, it } from "vitest";
import type { WorkspaceFile } from "@oide/contracts";
import {
  describeTaskFileChanges,
  ownCopyPath,
  pickInitialFile,
  planTaskFileRefresh,
} from "./task-file-refresh.js";

function file(id: string, path: string, content: string, extra: Partial<WorkspaceFile> = {}): WorkspaceFile {
  return {
    id,
    path,
    content,
    version: 1,
    contentSha256: "0".repeat(64),
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...extra,
  };
}

function plan(
  local: readonly WorkspaceFile[],
  server: readonly WorkspaceFile[],
  unsaved: Readonly<Record<string, string>> = {},
  requestedIds: ReadonlySet<string> = new Set(local.map((f) => f.id)),
) {
  return planTaskFileRefresh({
    local,
    server,
    requestedIds,
    readUnsavedText: (id) => unsaved[id],
  });
}

describe("planTaskFileRefresh", () => {
  it("takes over changed, new and removed read-only files", () => {
    const result = plan(
      [
        file("1", "Main.java", "mine"),
        file("2", "Queue.java", "old", { readOnly: true }),
        file("3", "Gone.java", "old", { readOnly: true }),
      ],
      [
        file("1", "Main.java", "mine"),
        file("2", "Queue.java", "new", { readOnly: true, version: 2 }),
        file("4", "Added.java", "new", { readOnly: true }),
      ],
    );
    expect(result.files.map((f) => [f.path, f.content])).toEqual([
      ["Main.java", "mine"],
      ["Queue.java", "new"],
      ["Added.java", "new"],
    ]);
    expect(result.adopted.map((f) => f.id)).toEqual(["2", "4"]);
    expect(result.removedIds).toEqual(["3"]);
    expect(result.changedPaths).toEqual(["Queue.java", "Added.java", "Gone.java"]);
  });

  it("never replaces text in an editable file, even if the server has another version", () => {
    const result = plan(
      [file("1", "Main.java", "typed a moment ago", { version: 3 })],
      [file("1", "Main.java", "older", { version: 4 })],
    );
    expect(result.files[0]).toMatchObject({ content: "typed a moment ago", version: 3 });
    expect(result.adopted).toEqual([]);
    expect(result.changedPaths).toEqual([]);
  });

  it("follows an own file that made room for a read-only one", () => {
    const result = plan(
      [file("1", "Main.java", "mine")],
      [
        file("1", "Main.java.eigene-fassung.txt", "mine"),
        file("2", "Main.java", "task", { readOnly: true }),
      ],
      { "1": "mine and more" },
    );
    expect(result.files[0]).toMatchObject({
      id: "1",
      path: "Main.java.eigene-fassung.txt",
      content: "mine and more",
    });
    expect(result.movedAside).toEqual([
      { from: "Main.java", to: "Main.java.eigene-fassung.txt" },
    ]);
    expect(result.rescue).toEqual([]);
  });

  it("keeps unsaved text visible but locked until a copy is stored", () => {
    const local = [file("1", "Main.java", "typed"), file("2", "Other.java", "typed too")];
    const server = [file("1", "Main.java", "task", { readOnly: true, version: 2 })];
    const result = plan(local, server, { "1": "typed", "2": "typed too" });
    expect(result.rescue).toEqual([
      { fileId: "1", path: "Main.java", content: "typed" },
      { fileId: "2", path: "Other.java", content: "typed too" },
    ]);
    expect(result.files.map((f) => [f.content, f.readOnly])).toEqual([
      ["typed", true],
      ["typed too", true],
    ]);
    expect(result.adopted).toEqual([]);
    expect(result.removedIds).toEqual([]);

    const afterwards = plan(result.files, server);
    expect(afterwards.files).toEqual(server);
    expect(afterwards.removedIds).toEqual(["2"]);
  });

  it("unlocks a file with the text of the server", () => {
    const next = file("1", "Main.java", "new", { version: 2 });
    const result = plan([file("1", "Main.java", "old", { readOnly: true })], [next]);
    expect(result.adopted).toEqual([next]);
    expect(result.changedPaths).toEqual(["Main.java"]);
  });

  it("keeps a file that was created while the server was answering", () => {
    const local = [file("1", "Main.java", "a"), file("9", "Fresh.java", "b")];
    const result = plan(local, [file("1", "Main.java", "a")], {}, new Set(["1"]));
    expect(result.files.map((f) => f.path)).toEqual(["Main.java", "Fresh.java"]);
    expect(result.removedIds).toEqual([]);
  });
});

describe("pickInitialFile", () => {
  it("starts in the first editable file", () => {
    const locked = file("1", "Queue.java", "", { readOnly: true });
    const hidden = file("2", ".hidden-tests/T.java", "", { readOnly: true, hiddenFromStudents: true });
    const own = file("3", "Main.java", "");
    expect(pickInitialFile([locked, hidden, own], "java")?.id).toBe("3");
    expect(pickInitialFile([hidden, locked], "java")?.id).toBe("1");
    expect(pickInitialFile([], "java")).toBeNull();
    // A kept text is not what learners go on working in.
    const kept = file("4", "Queue.java.eigene-fassung.txt", "");
    expect(pickInitialFile([kept, locked, own], "java")?.id).toBe("3");
    expect(pickInitialFile([locked, kept], "java")?.id).toBe("4");
  });
});

describe("texts", () => {
  it("names own copies like the server does", () => {
    expect(ownCopyPath("src/Main.java", 1)).toBe("src-Main.java.eigene-fassung.txt");
    expect(ownCopyPath("Main.java", 3)).toBe("Main.java.eigene-fassung-3.txt");
    expect(ownCopyPath("a".repeat(200), 1)).toHaveLength(120);
  });

  it("tells learners what changed and where their text is", () => {
    expect(
      describeTaskFileChanges({ changedPaths: [], movedAside: [], unrescuedPaths: [] }),
    ).toBeNull();
    expect(
      describeTaskFileChanges({
        changedPaths: ["Main.java"],
        movedAside: [{ from: "Main.java", to: "Main.java.eigene-fassung.txt" }],
        unrescuedPaths: [],
      }),
    ).toBe(
      "Deine Lehrkraft hat Dateien dieser Aufgabe geändert: „Main.java“. Dein Text aus „Main.java“ liegt jetzt in „Main.java.eigene-fassung.txt“.",
    );
    expect(
      describeTaskFileChanges({ changedPaths: [], movedAside: [], unrescuedPaths: ["Main.java"] }),
    ).toContain("noch nicht gespeichert");
  });
});
