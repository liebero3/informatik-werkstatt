import type { SharedFile, TrackedFileSnapshot } from "@oide/client-core";
import type { ModuleKind, WorkspaceFile } from "@oide/contracts";
import { describe, expect, it, vi } from "vitest";
import { canShareFiles } from "../collab-modules.js";
import {
  describeSharedSaveState,
  handBackFiles,
  isFinalRefusal,
  takeOverFiles,
} from "./collab-session.js";

const file = (id: string, content: string, changes: Partial<WorkspaceFile> = {}) =>
  ({ id, path: `${id}.py`, content, version: 1, ...changes }) as WorkspaceFile;

describe("canShareFiles", () => {
  it.each<[ModuleKind, string, boolean]>([
    ["java", "class Main {}", true],
    ["python", "", true],
    ["sql", "SELECT 1;", true],
    ["web", "<h1>Start</h1>", true],
    ["web", '{"schema":"oide.web.v1","files":[]}', false],
    ["blocks", "{}", false],
    ["automata", "{}", false],
    ["struktogramm", "{}", false],
  ])("%s with %s: %s", (moduleKind, content, expected) => {
    expect(canShareFiles(moduleKind, [file("1", content)])).toBe(expected);
  });
});

describe("takeOverFiles", () => {
  it("waits until no save is running and leaves read-only files out", async () => {
    let inFlight = true;
    const flushAll = vi.fn(async () => {
      // Typed while the first save was running, so a second one has begun.
      inFlight = flushAll.mock.calls.length < 2;
      return {} as never;
    });
    const held = await takeOverFiles(
      {
        flushAll,
        getFileState: (_workspaceId, fileId) =>
          ({
            fileId,
            content: "neu",
            savedContent: "alt",
            expectedVersion: 4,
            inFlight,
            dirty: true,
          }) as TrackedFileSnapshot,
      },
      "ws",
      () => [file("1", "neu"), file("2", "Vorlage", { readOnly: true })],
    );
    expect(flushAll).toHaveBeenCalledTimes(2);
    expect(held).toEqual([{ fileId: "1", savedContent: "alt", content: "neu", version: 4, isInJournal: true }]);
  });
});

it.each([
  [{ status: 403 }, true],
  [{ status: 409 }, true],
  [{ status: 401 }, false],
  [{ status: 503 }, false],
  [new TypeError("Failed to fetch"), false],
])("after %o joining automatically is over: %s", (error, expected) => {
  expect(isFinalRefusal(error)).toBe(expected);
});

describe("handBackFiles", () => {
  it("goes on saving what the session could not send", () => {
    const calls: string[] = [];
    const shared: SharedFile[] = [
      { fileId: "1", content: "neu", savedContent: "alt", version: 5, unsent: true, failed: true },
      { fileId: "2", content: "gut", savedContent: "gut", version: 3, unsent: false, failed: false },
    ];
    handBackFiles(
      {
        setSharedFiles: (files) => void calls.push(`shared ${files}`),
        registerFile: ({ fileId, content, version }) =>
          void calls.push(`register ${fileId} ${content} ${version}`),
        markDirty: (_workspaceId, fileId, content) => void calls.push(`dirty ${fileId} ${content}`),
      },
      { workspaceId: "ws", list: () => shared },
    );
    expect(calls).toEqual(["shared null", "register 1 alt 5", "dirty 1 neu", "register 2 gut 3"]);
  });
});

it("never calls text saved that the server has not confirmed", () => {
  expect(
    (["synced", "pending", "retrying", "refused"] as const).map(describeSharedSaveState),
  ).toEqual(["saved", "saving", "error", "error"]);
});
