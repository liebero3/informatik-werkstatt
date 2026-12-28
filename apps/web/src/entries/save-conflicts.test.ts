import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AuthClient,
  KeepaliveBudgetScheduler,
  MemoryOnlyDirtyJournal,
  SaveEngine,
} from "@oide/client-core";
import type { FileSaveRequest, WorkspaceFile } from "@oide/contracts";
import type { SaveConflictChoice } from "@oide/ui";
import {
  canKeepCopy,
  findOpenConflict,
  resolveSaveConflict,
  toReadableText,
  watchRefusals,
  type SaveConflict,
} from "./save-conflicts.js";

/** A file on the server that another device has changed from version 1 to 2. */
function setup() {
  const server = { version: 2, content: "theirs" };
  const conflicts: SaveConflict[] = [];
  const reply = (outcome: string, status: number, extra: object = {}) =>
    new Response(
      JSON.stringify({
        outcome,
        version: server.version,
        contentSha256: "a".repeat(64),
        showcaseOptOut: false,
        ...extra,
      }),
      { status, headers: { "Content-Type": "application/json" } },
    );
  const saveEngine = new SaveEngine({
    sharedDevice: false,
    authClient: new AuthClient(),
    dirtyJournal: new MemoryOnlyDirtyJournal(),
    keepaliveScheduler: new KeepaliveBudgetScheduler(),
    fetch: async (_url, init) => {
      const request = JSON.parse(String(init?.body)) as FileSaveRequest;
      if (request.expectedVersion !== server.version) {
        return reply("conflict", 409, {
          serverContent: server.content,
          serverVersion: server.version,
        });
      }
      server.version += 1;
      server.content = request.content;
      return reply("saved", 200);
    },
    onConflict: ({ workspaceId, fileId, serverContent, serverVersion }) =>
      conflicts.push({
        workspaceId,
        fileId,
        serverContent: serverContent ?? "",
        serverVersion,
      }),
  });
  saveEngine.registerFile({ workspaceId: "ws", fileId: "f", content: "start", version: 1 });
  const copy = { id: "copy", path: "main.py.eigene-fassung.txt", content: "mine", version: 1 };
  const storeServerState = vi.fn(async () => true);
  const storeCopy = vi.fn(async (): Promise<WorkspaceFile | "failed"> => copy as WorkspaceFile);
  const showServerText = vi.fn();
  return {
    server,
    conflicts,
    saveEngine,
    storeServerState,
    storeCopy,
    showServerText,
    copy,
    choose: (choice: SaveConflictChoice) =>
      resolveSaveConflict({
        conflict: conflicts.at(-1)!,
        choice,
        filePath: "main.py",
        saveEngine,
        storeServerState,
        storeCopy,
        showServerText,
      }),
  };
}

async function setupConflict() {
  const context = setup();
  context.saveEngine.markDirty("ws", "f", "mine");
  await context.saveEngine.flushAll("ws");
  expect(findOpenConflict(context.conflicts, context.saveEngine, "ws")).toBeDefined();
  return context;
}

describe("resolveSaveConflict", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps the own text after storing the other version", async () => {
    const { server, saveEngine, storeServerState, choose, conflicts } = await setupConflict();
    storeServerState.mockImplementationOnce(async () => {
      expect(server.content).toBe("theirs");
      return true;
    });
    expect(await choose("mine")).toBe(true);
    await saveEngine.flushAll("ws");
    expect(server.content).toBe("mine");
    expect(saveEngine.hasPendingOrFailedChanges("ws")).toBe(false);
    expect(findOpenConflict(conflicts, saveEngine, "ws")).toBeUndefined();
  });

  it("asks again if the server has changed once more in the meantime", async () => {
    const { server, saveEngine, choose, conflicts } = await setupConflict();
    server.version = 5;
    server.content = "newer";
    expect(await choose("mine")).toBe(true);
    await saveEngine.flushAll("ws");
    expect(server.content).toBe("newer");
    expect(conflicts.at(-1)).toMatchObject({ serverContent: "newer", serverVersion: 5 });
    expect(saveEngine.getFileState("ws", "f")?.content).toBe("mine");
  });

  it("takes the other version and saves further text on top of it", async () => {
    const { server, saveEngine, storeCopy, showServerText, choose } = await setupConflict();
    expect(await choose("other")).toBe(true);
    expect(storeCopy).not.toHaveBeenCalled();
    expect(showServerText).toHaveBeenCalledWith(expect.anything(), null);
    expect(saveEngine.hasPendingOrFailedChanges("ws")).toBe(false);
    saveEngine.markDirty("ws", "f", "theirs and more");
    expect((await saveEngine.flushAll("ws")).ok).toBe(true);
    expect(server.content).toBe("theirs and more");
  });

  it("takes the other version and keeps the own text as a file", async () => {
    const { saveEngine, storeCopy, showServerText, copy, choose } = await setupConflict();
    expect(await choose("both")).toBe(true);
    expect(storeCopy).toHaveBeenCalledWith("main.py.eigene-fassung.txt", "mine");
    expect(showServerText).toHaveBeenCalledWith(expect.anything(), copy);
    expect(saveEngine.getFileState("ws", "copy")?.expectedVersion).toBe(1);
  });

  it("changes nothing if the losing version cannot be stored", async () => {
    const { server, saveEngine, storeServerState, storeCopy, showServerText, choose, conflicts } =
      await setupConflict();
    storeServerState.mockResolvedValueOnce(false);
    storeCopy.mockResolvedValueOnce("failed");
    expect(await choose("mine")).toBe(false);
    expect(await choose("both")).toBe(false);
    expect(server.content).toBe("theirs");
    expect(showServerText).not.toHaveBeenCalled();
    expect(saveEngine.getFileState("ws", "f")?.content).toBe("mine");
    expect(findOpenConflict(conflicts, saveEngine, "ws")).toBeDefined();
  });

  it("does nothing any more once the task was left", async () => {
    const { server, saveEngine, storeServerState, choose } = await setupConflict();
    storeServerState.mockImplementationOnce(async () => {
      saveEngine.discardChanges("ws");
      return true;
    });
    expect(await choose("mine")).toBe(true);
    expect(saveEngine.getFileState("ws", "f")).toBeUndefined();
    expect(server.content).toBe("theirs");
  });
});

it("only blames the connection if the server did not refuse", async () => {
  const apiFetch = vi.fn<(path: string) => Promise<Response>>();
  const { request, describeFailure } = watchRefusals(apiFetch);
  apiFetch.mockResolvedValueOnce(new Response(null, { status: 400 }));
  await request("/files");
  expect(describeFailure()).toContain("abgelehnt");
  apiFetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
  await request("/files");
  expect(describeFailure()).toContain("Verbindung");
  apiFetch.mockResolvedValueOnce(new Response(null, { status: 403 }));
  await request("/files");
  apiFetch.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await expect(request("/files")).rejects.toThrow();
  expect(describeFailure()).toContain("Verbindung");
});

const STORED_WEB_PROJECT = JSON.stringify({
  schema: "oide.web.v1",
  entryHtml: "index.html",
  files: [
    { path: "index.html", mimeType: "text/html", content: "<h1>\nHallo" },
    { path: "style.css", mimeType: "text/css", content: "h1 {}" },
  ],
});

it("keeps copies of files that can be opened again", () => {
  expect(canKeepCopy("python", "x = 1")).toBe(true);
  expect(canKeepCopy("web", "h1 {}")).toBe(true);
  expect(canKeepCopy("web", STORED_WEB_PROJECT)).toBe(false);
  expect(canKeepCopy("blocks", "{}")).toBe(false);
});

describe("toReadableText", () => {
  it("shows the pages of a stored web project instead of the way they are stored", () => {
    expect(toReadableText("web", STORED_WEB_PROJECT)).toBe(
      "index.html:\n<h1>\nHallo\n\nstyle.css:\nh1 {}",
    );
  });

  it("shows a web file that is stored on its own, or a damaged project, as it is", () => {
    expect(toReadableText("web", "h1 {}")).toBe("h1 {}");
    const damaged = STORED_WEB_PROJECT.slice(0, -5);
    expect(toReadableText("web", damaged)).toBe(damaged);
  });

  it("offers nothing to read for diagrams, blocks and automata", () => {
    expect(toReadableText("struktogramm", "{}")).toBeNull();
    expect(toReadableText("blocks", "{}")).toBeNull();
    expect(toReadableText("automata", "{}")).toBeNull();
    expect(toReadableText("python", "x = 1")).toBe("x = 1");
  });
});
