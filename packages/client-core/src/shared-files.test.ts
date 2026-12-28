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
      { fileId, content: "alt", savedContent: "alt", version: 7, unsent: false, failed: false },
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
  let engine: SaveEngine;

  beforeEach(() => {
    vi.useFakeTimers();
    requests.length = 0;
    engine = new SaveEngine({
      sharedDevice: true,
      authClient: new AuthClient({ initialAccessToken: "oides_save_test_token_1234" }),
      dirtyJournal: new MemoryOnlyDirtyJournal(),
      keepaliveScheduler: new KeepaliveBudgetScheduler({ sendKeepalive: vi.fn() }),
      fetch: async (url, init) => {
        const { content, expectedVersion } = JSON.parse(String(init?.body)) as FileSaveRequest;
        requests.push(`${String(url).split("/").at(-1)}: ${content}`);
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

  afterEach(() => {
    engine.dispose();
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
    expect(requests).toEqual(["2: allein"]);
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

  it("takes a file back when it is registered again", async () => {
    const { shared } = createSharedFiles("ws", ["1", "2"]);
    engine.setSharedFiles(shared);
    engine.registerFile({ workspaceId: "ws", fileId: "1", content: "Vorlage", version: 9 });
    expect(shared.list().map(({ fileId }) => fileId)).toEqual(["2"]);
    engine.markDirty("ws", "1", "Vorlage!");
    await engine.flushAll("ws");
    expect(requests).toEqual(["1: Vorlage!"]);

    engine.resetFiles("ws");
    expect(shared.list()).toEqual([]);
  });
});
