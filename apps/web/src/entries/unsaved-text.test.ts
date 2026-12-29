import { describe, expect, it, vi } from "vitest";
import { MemoryOnlyDirtyJournal, type DirtyJournalEntry } from "@oide/client-core";
import type { WorkspaceDetail, WorkspaceFile } from "@oide/contracts";
import {
  JOURNAL_TIMEOUT_MS,
  collectNewerText,
  describeUnsavedText,
  formatTimeDe,
  readUnsavedText,
  withUnsavedText,
} from "./unsaved-text.js";

const TYPED_AT = new Date(2026, 11, 14, 10, 42).getTime();

function file(id: string, content: string, version = 3): WorkspaceFile {
  return {
    id,
    path: `${id}.py`,
    content,
    version,
    contentSha256: "a".repeat(64),
    updatedAt: "2026-12-14T10:00:00.000Z",
  } as WorkspaceFile;
}

function entry(details: Partial<DirtyJournalEntry>): DirtyJournalEntry {
  return {
    workspaceId: "ws",
    fileId: "a",
    content: "own",
    expectedVersion: 3,
    clientSessionId: "closed-tab",
    clientSeq: 7,
    updatedAt: TYPED_AT,
    ...details,
  };
}

async function journalWith(...entries: DirtyJournalEntry[]) {
  const journal = new MemoryOnlyDirtyJournal();
  for (const item of entries) {
    await journal.put(item);
  }
  return journal;
}

describe("readUnsavedText", () => {
  it("finds text of this workspace and tells whether the server has moved on", async () => {
    const journal = await journalWith(
      entry({}),
      entry({ fileId: "b", expectedVersion: 2 }),
      entry({ fileId: "gone" }),
      entry({ workspaceId: "other" }),
    );
    const files = [file("a", "server"), file("b", "server"), file("c", "server")];
    const unsaved = await readUnsavedText(journal, { id: "ws", files });
    expect(unsaved.map(({ fileId, isAnnounced }) => [fileId, isAnnounced])).toEqual([
      ["a", true],
      ["b", false],
    ]);
  });

  it("knows the text the unsaved one is based on, if possible", async () => {
    const journal = await journalWith(
      entry({ savedContent: "before", expectedVersion: 2 }),
      entry({ fileId: "sameVersion" }),
      entry({ fileId: "unknown", expectedVersion: 2 }),
    );
    const files = ["a", "sameVersion", "unknown"].map((id) => file(id, "server"));
    const unsaved = await readUnsavedText(journal, { id: "ws", files });
    expect(unsaved.map(({ savedContent }) => savedContent)).toEqual(["before", "server", ""]);
  });

  it("knows all pages the text was typed on, because the server may have parts of it", async () => {
    const older = { clientSessionId: "older", clientSeq: 2 };
    const journal = await journalWith(entry({ formerOrigins: [older] }));
    const [unsaved] = await readUnsavedText(journal, { id: "ws", files: [file("a", "server")] });
    expect(unsaved!.formerOrigins).toEqual([{ clientSessionId: "closed-tab", clientSeq: 7 }, older]);
  });

  it("drops text that reached the server after all", async () => {
    const journal = await journalWith(entry({ content: "server" }));
    expect(await readUnsavedText(journal, { id: "ws", files: [file("a", "server", 4)] })).toEqual(
      [],
    );
    expect(await journal.listAll()).toEqual([]);
  });

  it("waits for slow storage", async () => {
    vi.useFakeTimers();
    const journal = await journalWith();
    vi.spyOn(journal, "listForWorkspace").mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5_000));
      return [entry({})];
    });
    const slow = readUnsavedText(journal, { id: "ws", files: [file("a", "server")] });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await slow).toHaveLength(1);
    vi.useRealTimers();
  });

  it("opens the task even if the browser refuses or blocks its storage", async () => {
    vi.useFakeTimers();
    const journal = await journalWith();
    const workspace = { id: "ws", files: [file("a", "server")] };
    vi.spyOn(journal, "listForWorkspace").mockRejectedValueOnce(new Error("denied"));
    expect(await readUnsavedText(journal, workspace)).toEqual([]);
    vi.spyOn(journal, "listForWorkspace").mockReturnValueOnce(new Promise(() => {}));
    const blocked = readUnsavedText(journal, workspace);
    await vi.advanceTimersByTimeAsync(JOURNAL_TIMEOUT_MS);
    expect(await blocked).toEqual([]);
    vi.useRealTimers();
  });
});

it("puts the text back with the version it was based on", async () => {
  const workspace = {
    id: "ws",
    files: [file("a", "server"), file("b", "server")],
  } as unknown as WorkspaceDetail;
  const journal = await journalWith(entry({ expectedVersion: 2 }));
  const { files } = withUnsavedText(workspace, await readUnsavedText(journal, workspace));
  expect(files.map(({ content, version }) => [content, version])).toEqual([
    ["own", 2],
    ["server", 3],
  ]);
});

it("finds what was typed or saved while an older state was being restored", () => {
  const states: Record<string, object> = {
    typed: { content: "typed", dirty: true, expectedVersion: 3 },
    savedLater: { content: "saved later", dirty: false, expectedVersion: 5 },
    untouched: { content: "old", dirty: false, expectedVersion: 3 },
  };
  const saveEngine = {
    getFileState: (_workspaceId: string, fileId: string) => states[fileId],
  } as unknown as Parameters<typeof collectNewerText>[0];
  const files = ["typed", "savedLater", "untouched", "restoredFile"].map((id) => file(id, "", 4));
  expect(
    collectNewerText(saveEngine, { id: "ws", moduleKind: "python", files }).map((item) => [
      item.content,
      item.expectedVersion,
    ]),
  ).toEqual([
    ["typed", 3],
    ["saved later", 5],
  ]);
  expect(collectNewerText(saveEngine, { id: "ws", moduleKind: "blocks", files })).toEqual([]);
});

describe("describeUnsavedText", () => {
  const item = {
    fileId: "a",
    path: "a.py",
    content: "own",
    expectedVersion: 3,
    savedContent: "server",
    formerOrigins: [],
    typedAt: TYPED_AT,
    isAnnounced: true,
  };
  const now = new Date(2026, 11, 15);

  it("leaves conflicts to their dialog", () => {
    expect(describeUnsavedText([], false, now)).toBeNull();
    expect(describeUnsavedText([{ ...item, isAnnounced: false }], false, now)).toBeNull();
    expect(describeUnsavedText([item], false, now)).toBe(
      "Dein letzter Text in „a.py“ (14. Dezember um 10:42 Uhr) war noch nicht gespeichert. Er ist jetzt wieder da.",
    );
  });

  it("does not pretend that late text still counts in an exam", () => {
    expect(describeUnsavedText([{ ...item, isAnnounced: false }], true, now)).toContain("verspätet");
  });

  it("shows the day only if it is not today", () => {
    expect(formatTimeDe(TYPED_AT, new Date(2026, 11, 14, 23))).toBe("10:42 Uhr");
  });
});
