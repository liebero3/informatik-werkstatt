import { describe, expect, it, vi } from "vitest";
import {
  AuthClient,
  KeepaliveBudgetScheduler,
  MemoryOnlyDirtyJournal,
  SaveEngine,
} from "@oide/client-core";
import type { FileSaveRequest, WorkspaceFile } from "@oide/contracts";
import {
  describeTaskFileChanges,
  ownCopyPath,
  pickInitialFile,
  planTaskFileRefresh,
  refreshTaskFiles,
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

describe("refreshTaskFiles", () => {
  /** An open workspace whose text in `unsaved` has not reached the server yet. */
  function openWorkspace(local: readonly WorkspaceFile[], unsaved: Readonly<Record<string, string>>) {
    let files = local;
    const saves: { id: string; content: string; expectedVersion: number }[] = [];
    const journal = new MemoryOnlyDirtyJournal();
    const saveEngine = new SaveEngine({
      sharedDevice: true,
      authClient: new AuthClient({ initialAccessToken: "oides_tok_1234567890" }),
      dirtyJournal: journal,
      keepaliveScheduler: new KeepaliveBudgetScheduler({ sendKeepalive: vi.fn() }),
      fetch: async (url, init) => {
        const { content, expectedVersion } = JSON.parse(String(init?.body)) as FileSaveRequest;
        saves.push({ id: String(url).split("/").at(-1) ?? "", content, expectedVersion });
        return Response.json({
          outcome: "saved",
          version: expectedVersion + 1,
          contentSha256: "a".repeat(64),
          showcaseOptOut: false,
        });
      },
    });
    for (const f of local) {
      saveEngine.registerFile({
        workspaceId: "ws",
        fileId: f.id,
        content: f.content,
        version: f.version,
      });
    }
    for (const [id, content] of Object.entries(unsaved)) {
      saveEngine.markDirty("ws", id, content);
    }
    const storeCopy = vi.fn(
      async (path: string, content: string): Promise<WorkspaceFile | "taken" | "failed"> =>
        file(`copy-of-${path}`, path, content),
    );
    return {
      saveEngine,
      journal,
      storeCopy,
      files: () => files,
      type: (id: string, content: string) => {
        files = files.map((f) => (f.id === id ? { ...f, content } : f));
      },
      refresh: (server: readonly WorkspaceFile[], isStillOpen = () => true) =>
        refreshTaskFiles({
          workspaceId: "ws",
          server,
          requestedIds: new Set(local.map((f) => f.id)),
          saveEngine,
          readFiles: () => files,
          show: (next) => {
            files = next;
            // Whatever is shown can be typed into at once.
            for (const f of next) {
              expect(saveEngine.getFileState("ws", f.id), f.path).toBeDefined();
            }
          },
          storeCopy,
          isStillOpen,
        }),
      /** Types into every editable file and returns what the server was asked to store. */
      saveAll: async () => {
        for (const f of files.filter((candidate) => candidate.readOnly !== true)) {
          saveEngine.markDirty("ws", f.id, `next ${f.path}`);
          await saveEngine.flushFile("ws", f.id);
        }
        return saves;
      },
    };
  }

  const LOCKED = { readOnly: true } as const;

  it("makes every file of the same change ready for typing while text is rescued", async () => {
    const ws = openWorkspace(
      [
        file("main", "Main.java", "old", { version: 3 }),
        file("unlocked", "Zahl.java", "given", { ...LOCKED, version: 2 }),
        file("removed", "Alt.java", "given", LOCKED),
        file("moved", "Neu.java", "own", { version: 5 }),
        file("other", "Notiz.txt", "own", { version: 7 }),
      ],
      { main: "typed" },
    );
    const notice = await ws.refresh([
      file("main", "Main.java", "task", { ...LOCKED, version: 4 }),
      file("unlocked", "Zahl.java", "free", { version: 6 }),
      file("moved", "Neu.java.eigene-fassung.txt", "own", { version: 5 }),
      file("new-locked", "Neu.java", "task", LOCKED),
      file("new", "Loesung.java", "start", { version: 1 }),
      file("other", "Notiz.txt", "own", { version: 7 }),
    ]);

    expect(ws.files().map((f) => [f.path, f.content, f.readOnly === true])).toEqual([
      ["Main.java", "task", true],
      ["Zahl.java", "free", false],
      ["Neu.java.eigene-fassung.txt", "own", false],
      ["Neu.java", "task", true],
      ["Loesung.java", "start", false],
      ["Notiz.txt", "own", false],
      ["Main.java.eigene-fassung.txt", "typed", false],
    ]);
    expect(notice).toBe(
      "Die Lehrkraft hat Dateien dieser Aufgabe geändert: „Zahl.java“, „Neu.java“, „Alt.java“, „Main.java“. Dein Text aus „Neu.java“ liegt jetzt in „Neu.java.eigene-fassung.txt“. Dein Text aus „Main.java“ liegt jetzt in „Main.java.eigene-fassung.txt“.",
    );
    // The rescued text is neither sent again nor restored after a reload.
    expect(ws.saveEngine.hasPendingOrFailedChanges("ws")).toBe(false);
    expect(await ws.journal.listAll()).toEqual([]);
    expect(ws.saveEngine.getFileState("ws", "removed")).toBeUndefined();
    expect(
      (await ws.saveAll()).map((save) => [save.id, save.content, save.expectedVersion]),
    ).toEqual([
      ["unlocked", "next Zahl.java", 6],
      ["moved", "next Neu.java.eigene-fassung.txt", 5],
      ["new", "next Loesung.java", 1],
      ["other", "next Notiz.txt", 7],
      ["copy-of-Main.java.eigene-fassung.txt", "next Main.java.eigene-fassung.txt", 1],
    ]);
  });

  it("removes a file that is gone once its text is stored", async () => {
    const ws = openWorkspace([file("1", "Main.java", "old"), file("2", "Other.java", "old")], {
      "2": "typed",
    });
    const notice = await ws.refresh([file("1", "Main.java", "old")]);
    expect(ws.files().map((f) => f.path)).toEqual(["Main.java", "Other.java.eigene-fassung.txt"]);
    expect(ws.saveEngine.getFileState("ws", "2")).toBeUndefined();
    // Perhaps a partner did that, so nobody is named.
    expect(notice).toBe(
      "„Other.java“ wurde gelöscht. Dein Text aus „Other.java“ liegt jetzt in „Other.java.eigene-fassung.txt“.",
    );
  });

  it("keeps what is typed into other files while a copy is stored", async () => {
    const ws = openWorkspace([file("1", "Main.java", "old"), file("2", "Other.java", "old")], {
      "1": "typed",
    });
    ws.storeCopy.mockImplementationOnce(async () => {
      ws.type("2", "typed in the meantime");
      return "taken";
    });
    await ws.refresh([file("1", "Main.java", "task", LOCKED), file("2", "Other.java", "old")]);
    expect(ws.files().map((f) => [f.path, f.content])).toEqual([
      ["Main.java", "task"],
      ["Other.java", "typed in the meantime"],
      ["Main.java.eigene-fassung-2.txt", "typed"],
    ]);
  });

  it("keeps the text if no copy can be stored and rescues it at the next occasion", async () => {
    const ws = openWorkspace([file("1", "Main.java", "old")], { "1": "typed" });
    ws.storeCopy.mockResolvedValueOnce("failed");
    const server = [
      file("1", "Main.java", "task", { ...LOCKED, version: 2 }),
      file("2", "Loesung.java", "start"),
    ];
    expect(await ws.refresh(server)).toContain("noch nicht gespeichert");
    expect(ws.files()[0]).toMatchObject({ content: "typed", readOnly: true });
    expect(ws.saveEngine.getFileState("ws", "1")).toMatchObject({ content: "typed", dirty: true });

    // Unlocked again by then: the text of the learner must not be replaced without a copy.
    const unlocked = [file("1", "Main.java", "free", { version: 3 }), file("2", "Loesung.java", "start")];
    expect(await ws.refresh(unlocked)).toContain("„Main.java.eigene-fassung.txt“");
    expect(ws.files().map((f) => [f.path, f.content])).toEqual([
      ["Main.java", "free"],
      ["Loesung.java", "start"],
      ["Main.java.eigene-fassung.txt", "typed"],
    ]);
    expect((await ws.saveAll())[0]).toMatchObject({ id: "1", expectedVersion: 3 });
  });

  it("changes nothing more once another workspace is open", async () => {
    const ws = openWorkspace([file("1", "Main.java", "old")], { "1": "typed" });
    let isOpen = true;
    ws.storeCopy.mockImplementationOnce(async (path, content) => {
      isOpen = false;
      return file("copy", path, content);
    });
    const notice = await ws.refresh([file("1", "Main.java", "task", LOCKED)], () => isOpen);
    expect(notice).toBeNull();
    expect(ws.files().map((f) => f.content)).toEqual(["typed"]);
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
    // Neither is a robot level a program, nor a kept text what learners go on working in.
    const level = file("5", "level.grid.json", "");
    expect(pickInitialFile([level, file("6", "blocks.json", "")], "blocks")?.id).toBe("6");
    const kept = file("4", "Queue.java.eigene-fassung.txt", "");
    expect(pickInitialFile([kept, locked, own], "java")?.id).toBe("3");
    expect(pickInitialFile([locked, kept], "java")?.id).toBe("4");
  });

  it.each([
    ["python", ["alt.py", "main.py"], "main.py"],
    ["blocks", ["daten.json", "program.blocks.json"], "program.blocks.json"],
    ["blocks", ["program.blocks.json", "blocks.json"], "blocks.json"],
    ["automata", ["daten.json", "a.automata.json"], "a.automata.json"],
    // All Java files belong together, so the order of the teacher counts.
    ["java", ["Queue.java", "Main.java"], "Queue.java"],
    // „Prüfen“ does not exist for web projects: learners start in the page of the preview.
    ["web", ["style.css", "about.html", "index.html"], "index.html"],
    ["web", ["level.grid.json", "style.css"], "style.css"],
  ] as const)("starts in the main program: %s %j", (kind, paths, expected) => {
    const files = paths.map((path) => file(path, path, ""));
    expect(pickInitialFile(files, kind)?.path).toBe(expected);
  });

  it("continues in a stored web project, which holds all files of the learner, else in a page", () => {
    const style = file("1", "style.css", "h1 {}");
    const page = file("2", "index.html", "<h1></h1>");
    const stored = file("3", "project.web.json", '{ "schema": "oide.web.v1", "files": []');
    expect(pickInitialFile([style], "web")?.id).toBe("1");
    expect(pickInitialFile([style, page], "web")?.id).toBe("2");
    expect(pickInitialFile([style, page, stored], "web")?.id).toBe("3");
    // The page the preview starts with.
    const about = file("4", "about.html", "<h1></h1>");
    expect(pickInitialFile([about, page], "web")?.id).toBe("2");
    expect(pickInitialFile([style, about], "web")?.id).toBe("4");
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
      describeTaskFileChanges({ changedPaths: [], deletedPaths: [], movedAside: [], unrescuedPaths: [] }),
    ).toBeNull();
    expect(
      describeTaskFileChanges({
        changedPaths: ["Main.java"],
        deletedPaths: [],
        movedAside: [{ from: "Main.java", to: "Main.java.eigene-fassung.txt" }],
        unrescuedPaths: [],
      }),
    ).toBe(
      "Die Lehrkraft hat Dateien dieser Aufgabe geändert: „Main.java“. Dein Text aus „Main.java“ liegt jetzt in „Main.java.eigene-fassung.txt“.",
    );
    expect(
      describeTaskFileChanges({ changedPaths: [], deletedPaths: [], movedAside: [], unrescuedPaths: ["Main.java"] }),
    ).toContain("noch nicht gespeichert");
  });
});
