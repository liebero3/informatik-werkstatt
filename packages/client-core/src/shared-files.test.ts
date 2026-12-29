import type { FileSaveRequest } from "@oide/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthClient } from "./auth-client.js";
import { MemoryOnlyDirtyJournal } from "./dirty-journal.js";
import { KeepaliveBudgetScheduler } from "./keepalive-scheduler.js";
import { SaveEngine } from "./save-engine.js";
import type { SharedFile, SharedFiles } from "./shared-files.js";

function createSharedFiles(workspaceId: string, fileIds: readonly string[]) {
  const files = new Map<string, SharedFile>(
    fileIds.map((fileId) => [
      fileId,
      {
        fileId,
        content: "alt",
        savedContent: "alt",
        version: 7,
        clientSeq: 0,
        formerOrigins: [],
        unsent: false,
        failed: false,
      },
    ]),
  );
  const change = (fileId: string, changes: Partial<SharedFile>) =>
    files.set(fileId, { ...files.get(fileId)!, ...changes });
  const shared = {
    workspaceId,
    list: () => [...files.values()],
    get: (fileId) => files.get(fileId),
    setText: vi.fn((fileId: string, content: string) => change(fileId, { content, unsent: true })),
    flush: vi.fn(async () => {}),
    remove: vi.fn((fileId: string) => void files.delete(fileId)),
  } satisfies SharedFiles;
  return { shared, change };
}

describe("SaveEngine during a pair session", () => {
  const requests: string[] = [];
  const journal = new MemoryOnlyDirtyJournal();
  let answer: () => Promise<void>;
  let engine: SaveEngine;

  beforeEach(() => {
    vi.useFakeTimers();
    requests.length = 0;
    answer = async () => {};
    engine = new SaveEngine({
      sharedDevice: true,
      authClient: new AuthClient({ initialAccessToken: "oides_save_test_token_1234" }),
      dirtyJournal: journal,
      keepaliveScheduler: new KeepaliveBudgetScheduler({ sendKeepalive: vi.fn() }),
      fetch: async (url, init) => {
        const { content, clientSeq, expectedVersion } = JSON.parse(
          String(init?.body),
        ) as FileSaveRequest;
        requests.push(`${String(url).split("/").at(-1)}: ${content} (${clientSeq})`);
        await answer();
        return new Response(
          JSON.stringify({
            outcome: "saved",
            version: expectedVersion + 1,
            contentSha256: "a".repeat(64),
            showcaseOptOut: false,
          }),
        );
      },
    });
    for (const fileId of ["1", "2"]) {
      engine.registerFile({ workspaceId: "ws", fileId, content: "alt", version: 7 });
    }
  });

  afterEach(async () => {
    engine.dispose();
    await journal.clearAll();
    vi.useRealTimers();
  });

  it("passes edits of shared files on and saves the others itself", async () => {
    const { shared } = createSharedFiles("ws", ["1"]);
    // Planned, but not sent yet: from now on the session is responsible.
    engine.markDirty("ws", "1", "getippt");
    engine.setSharedFiles(shared);
    engine.markDirty("ws", "1", "gemeinsam");
    engine.markDirty("ws", "2", "allein");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(shared.setText.mock.calls).toEqual([["1", "gemeinsam"]]);
    expect(requests).toEqual(["2: allein (1)"]);
    // Only the session knows when this text is safe.
    expect(await journal.listForWorkspace("ws")).toMatchObject([
      { fileId: "1", content: "getippt" },
    ]);
  });

  it("counts unsent shared text as unsaved, but only in its workspace", async () => {
    const { shared, change } = createSharedFiles("ws", ["1"]);
    engine.setSharedFiles(shared);
    expect(engine.hasPendingOrFailedChanges("ws")).toBe(false);

    change("1", { content: "neu", unsent: true, failed: true });
    expect(engine.hasPendingOrFailedChanges("ws")).toBe(true);
    expect(engine.hasRetryableDirtyChanges("ws")).toBe(true);
    expect(engine.getFailureKind("ws")).toBe("error");
    expect(engine.hasPendingOrFailedChanges("other")).toBe(false);
    expect(engine.getFileState("ws", "1")).toMatchObject({
      content: "neu",
      savedContent: "alt",
      expectedVersion: 7,
      dirty: true,
    });
    expect(await engine.flushAll("ws")).toMatchObject({ ok: false, failedFileIds: ["1"] });
    expect(shared.flush).toHaveBeenCalledOnce();

    change("1", { savedContent: "neu", version: 8, unsent: false, failed: false });
    expect(await engine.flushAll("ws")).toMatchObject({ ok: true });
    expect(engine.getFailureKind("ws")).toBeNull();
  });

  it("does not mind the answer to a save that was running when the session began", async () => {
    const answered = Promise.withResolvers<void>();
    answer = () => answered.promise;
    engine.markDirty("ws", "1", "getippt");
    void engine.flushAll("ws");
    const { shared } = createSharedFiles("ws", ["1"]);
    engine.setSharedFiles(shared);
    answered.resolve();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(requests).toEqual(["1: getippt (1)"]);
    expect(engine.getFileState("ws", "1")).toMatchObject({ content: "alt", expectedVersion: 7 });
  });

  it("goes on saving what the session could not send", async () => {
    const { shared, change } = createSharedFiles("ws", ["1", "2"]);
    const formerOrigins = [{ clientSessionId: "closed", clientSeq: 3 }];
    engine.setSharedFiles(shared);
    change("1", { content: "neu", version: 9, clientSeq: 40, formerOrigins, unsent: true });
    engine.takeBackSharedFiles();
    expect(engine.getFileState("ws", "1")).toMatchObject({
      content: "neu",
      savedContent: "alt",
      expectedVersion: 9,
      dirty: true,
      formerOrigins,
    });
    expect(await journal.listForWorkspace("ws")).toMatchObject([
      { fileId: "1", content: "neu", formerOrigins },
    ]);
    await engine.flushAll("ws");
    // The number goes on, because the server may have received earlier ones from the session.
    expect(requests).toEqual(["1: neu (42)"]);
    expect(await journal.listForWorkspace("ws")).toEqual([]);
    expect(engine.getFileState("ws", "1")).toMatchObject({ dirty: false, formerOrigins: [] });
  });

  it("takes a file back when it is registered again", async () => {
    const { shared } = createSharedFiles("ws", ["1", "2"]);
    engine.setSharedFiles(shared);
    engine.registerFile({ workspaceId: "ws", fileId: "1", content: "Vorlage", version: 9 });
    expect(shared.list().map(({ fileId }) => fileId)).toEqual(["2"]);
    engine.markDirty("ws", "1", "Vorlage!");
    await engine.flushAll("ws");
    expect(requests).toEqual(["1: Vorlage! (2)"]);

    engine.resetFiles("ws");
    expect(shared.list()).toEqual([]);
  });
});
