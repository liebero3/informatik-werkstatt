import { MemoryOnlyDirtyJournal } from "@oide/client-core";
import {
  COLLAB_MAX_UPDATES_PER_PUSH,
  type CollabSerializedUpdate,
  type WorkspaceFile,
} from "@oide/contracts";
import { SharedDocument } from "@oide/ui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SharedFileSet,
  UNCONFIRMED_GRACE_MS,
  type HeldFile,
  type SharedFileSetOptions,
} from "./shared-file-set.js";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const file = (id: string, content: string, version = 1, changes: Partial<WorkspaceFile> = {}) =>
  ({ id, path: `${id}.py`, content, version, ...changes }) as WorkspaceFile;
const held = (fileId: string, savedContent: string, content: string, version = 1): HeldFile => ({
  fileId,
  savedContent,
  content,
  version,
});

describe("SharedFileSet", () => {
  /** What the server has of the file "1". */
  let server: SharedDocument;
  let pushes: { version: number; updates: CollabSerializedUpdate[] }[];
  let status: number;
  const journal = new MemoryOnlyDirtyJournal();

  const create = (options: Partial<SharedFileSetOptions> = {}) =>
    new SharedFileSet({
      workspaceId: "ws",
      journal,
      rejoin: async () => false,
      apiFetch: async (path, init) => {
        if (path.includes("/state?")) {
          return json({ version: server.version, content: server.text });
        }
        if (status !== 200) {
          return json({ code: "refused" }, status);
        }
        const body = JSON.parse(String(init?.body)) as (typeof pushes)[number];
        pushes.push(body);
        if (body.version !== server.version) {
          return json({ code: "collab_version_conflict" }, 409);
        }
        server.receive(server.version + body.updates.length, body.updates);
        return json({ version: server.version });
      },
      ...options,
    });

  beforeEach(() => {
    vi.useFakeTimers();
    server = new SharedDocument({ clientId: "server", version: 1, content: "start\n" });
    pushes = [];
    status = 200;
  });
  afterEach(async () => {
    vi.useRealTimers();
    await journal.delete("ws", "1");
  });

  it("merges what was typed before and while the session starts", async () => {
    const texts: string[] = [];
    const files = create({
      heldFiles: [held("1", "start\n", "start\nvorher\n")],
      onTextChange: (_fileId, content) => texts.push(content),
    });
    files.setText("1", "start\nvorher\nwaehrend\n");
    expect(files.get("1")).toMatchObject({ unsent: true, savedContent: "start\n" });

    server = new SharedDocument({ clientId: "server", version: 5, content: "Tipp\nstart\n" });
    const flushed = files.flush();
    files.start([file("1", server.text, 5)], null);
    await flushed;
    expect(server.text).toBe("Tipp\nstart\nvorher\nwaehrend\n");
    expect(texts).toEqual([server.text]);
    expect(files.state).toBe("synced");
  });

  it("keeps an own save that the loaded files do not contain yet", async () => {
    server = new SharedDocument({ clientId: "server", version: 2, content: "start\nneu\n" });
    const files = create({ heldFiles: [held("1", "start\nneu\n", "start\nneu\n", 2)] });
    files.start([file("1", "start\n", 1)], null);
    expect(files.get("1")).toMatchObject({ content: "start\nneu\n", version: 2 });
  });

  it("has typed text in the journal at once when the page may be closed", async () => {
    const files = create({
      heldFiles: [held("1", "start\n", "start\n")],
      apiFetch: () => new Promise(() => {}),
    });
    files.setText("1", "start\nwaehrend\n");
    void files.flush();
    expect(await journal.listForWorkspace("ws")).toMatchObject([{ content: "start\nwaehrend\n" }]);
    files.start([file("1", server.text)], null);
    files.setText("1", "start\nwaehrend\ndanach\n");
    void files.flush();
    expect(await journal.listForWorkspace("ws")).toMatchObject([
      { content: "start\nwaehrend\ndanach\n" },
    ]);
    files.close();
  });

  it.each(["<html>Bitte im WLAN anmelden</html>", "{}"])(
    "does not take a page of the network for the answer of the server: %s",
    async (page) => {
      let isOnline = false;
      const online = create();
      const files = create({
        apiFetch: async (path, init) =>
          isOnline ? online["options"].apiFetch(path, init) : new Response(page),
      });
      files.start([file("1", server.text)], null);
      files.setText("1", "start!\n");
      await vi.advanceTimersByTimeAsync(0);
      expect(files.state).toBe("retrying");
      expect(files.get("1")).toMatchObject({ unsent: true, failed: true });
      expect(await journal.listForWorkspace("ws")).toMatchObject([{ content: "start!\n" }]);
      await files.catchUpAll();
      expect(files.get("1")).toMatchObject({ unsent: true });

      isOnline = true;
      await files.flush();
      expect(server.text).toBe("start!\n");
      expect(files.state).toBe("synced");
    },
  );

  it.each([
    [403, "file_locked"],
    [404, "file_not_found"],
  ])("does not mix unsent text with a file that is locked or gone (HTTP %i)", async (code, reason) => {
    const onFilesChanged = vi.fn();
    const online = create();
    let isLocked = false;
    const apiFetch = vi.fn<SharedFileSetOptions["apiFetch"]>(async (path, init) =>
      isLocked ? json({ code: reason }, code) : online["options"].apiFetch(path, init),
    );
    const files = create({ apiFetch, onFilesChanged });
    files.start([file("1", server.text)], null);
    isLocked = true;
    files.setText("1", "start\nmeins\n");
    await vi.advanceTimersByTimeAsync(0);
    expect(onFilesChanged).toHaveBeenCalledOnce();
    expect(files.get("1")).toMatchObject({ content: "start\nmeins\n", unsent: true });
    expect(files.state).toBe("refused");

    // Saving again and coming back after a break give the page another chance to keep the text.
    await files.flush();
    expect(onFilesChanged).toHaveBeenCalledTimes(2);
    await files.catchUpAll();
    expect(onFilesChanged).toHaveBeenCalledTimes(3);

    // The page has read the locked file, which must not start all of this again.
    apiFetch.mockClear();
    files.update([file("1", "fertig\n", 2, { readOnly: true })], [], null);
    await vi.advanceTimersByTimeAsync(0);
    expect(apiFetch).not.toHaveBeenCalled();
    expect(files.get("1")).toMatchObject({ content: "start\nmeins\n" });
  });

  it("the editor of a file that has left the session does not bring its text back", () => {
    const onTextChange = vi.fn();
    const files = create({ onTextChange });
    files.start([file("1", server.text)], null);
    const document = files.getDocument("1")!;
    const view = {} as Parameters<SharedDocument["connectView"]>[0];
    document.connectView(view);
    files.remove("1");
    document.disconnectView(view);
    expect(onTextChange).not.toHaveBeenCalled();
  });

  it("sends a long pasted text and hundreds of waiting updates in parts", async () => {
    const files = create();
    files.start([file("1", server.text)], null);
    status = 503;
    files.setText("1", `${"zeile\n".repeat(2_000)}start\n`);
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < COLLAB_MAX_UPDATES_PER_PUSH + 50; i += 1) {
      files.setText("1", `${files.get("1")!.content}x`);
    }
    status = 200;
    await files.flush();
    expect(pushes.length).toBeGreaterThan(1);
    expect(pushes.every(({ updates }) => updates.length <= COLLAB_MAX_UPDATES_PER_PUSH)).toBe(true);
    expect(server.text).toBe(files.get("1")!.content);
    expect(server.text).toHaveLength(6 * 2_001 + COLLAB_MAX_UPDATES_PER_PUSH + 50);
  });

  it.each([
    [401, "retrying"],
    [503, "retrying"],
    [429, "retrying"],
    [400, "refused"],
    [413, "refused"],
  ])("HTTP %i is shown as %s and the text goes into the journal", async (code, state) => {
    const files = create();
    files.start([file("1", server.text)], null);
    status = code;
    files.setText("1", "start!\n");
    await vi.advanceTimersByTimeAsync(UNCONFIRMED_GRACE_MS);
    expect(files.state).toBe(state);
    expect(await journal.listForWorkspace("ws")).toMatchObject([
      { fileId: "1", content: "start!\n", savedContent: "start\n", expectedVersion: 1 },
    ]);

    status = 200;
    await files.flush();
    expect(files.state).toBe("synced");
    expect(server.text).toBe("start!\n");
    expect(await journal.listForWorkspace("ws")).toEqual([]);
  });

  it.each([
    ["the text is new", "start\nneu\n", "Tipp\nstart\nneu\n"],
    ["the server has the same text", "Tipp\nstart\n", "Tipp\nstart\n"],
    ["everything was deleted again", "start\n", "Tipp\nstart\n"],
  ])("clears the journal of a file that was still due, although the answer is quick: %s", async (_case, content, expected) => {
    await journal.put({
      workspaceId: "ws",
      fileId: "1",
      content,
      expectedVersion: 1,
      clientSessionId: "solo",
      clientSeq: 1,
      updatedAt: 0,
    });
    server = new SharedDocument({ clientId: "server", version: 2, content: "Tipp\nstart\n" });
    const files = create({ heldFiles: [{ ...held("1", "start\n", content), isInJournal: true }] });
    // Until the session has begun the text only exists here and in the journal.
    expect(files.get("1")).toMatchObject({ unsent: true });
    files.start([file("1", server.text, 2)], null);
    await vi.advanceTimersByTimeAsync(0);
    expect(server.text).toBe(expected);
    expect(await journal.listForWorkspace("ws")).toEqual([]);
  });

  it("an undone change that the server refuses does not block later ones", async () => {
    const files = create({
      apiFetch: async (path, init) => {
        if (path.includes("/state?")) {
          return json({ version: server.version, content: server.text, updates: [] });
        }
        const body = JSON.parse(String(init?.body)) as (typeof pushes)[number];
        if (JSON.stringify(body).length > 1_000) {
          return json({ code: "collab_doc_too_large" }, 413);
        }
        server.receive(server.version + body.updates.length, body.updates);
        return json({ version: server.version });
      },
    });
    files.start([file("1", server.text)], null);
    files.setText("1", `start\n${"x".repeat(2_000)}`);
    await vi.advanceTimersByTimeAsync(0);
    expect(files.state).toBe("refused");

    files.setText("1", "start\n");
    await vi.advanceTimersByTimeAsync(0);
    expect(files.state).toBe("synced");
    files.setText("1", "start\nweiter\n");
    await vi.advanceTimersByTimeAsync(0);
    expect(server.text).toBe("start\nweiter\n");
    expect(await journal.listForWorkspace("ws")).toEqual([]);
  });

  it.each(["after", "before"])(
    "everything is fine again when the own update arrives %s the request has failed",
    async (order) => {
      const onStateChange = vi.fn();
      const answer = Promise.withResolvers<Response>();
      const files = create({ onStateChange, apiFetch: () => answer.promise });
      files.start([file("1", server.text)], null);
      files.setText("1", "start!\n");
      const updates = files.getDocument("1")!.nextUpdates(9);
      await vi.advanceTimersByTimeAsync(UNCONFIRMED_GRACE_MS);
      expect(files.state).toBe("pending");
      expect(await journal.listForWorkspace("ws")).toHaveLength(1);
      const fail = async () => {
        answer.reject(new TypeError("connection lost"));
        await vi.advanceTimersByTimeAsync(0);
      };
      if (order === "after") {
        await fail();
        expect(files.state).toBe("retrying");
      }
      onStateChange.mockClear();
      files.receive({ fileId: "1", version: 2, updates });
      expect(onStateChange).toHaveBeenCalled();
      expect(files.state).toBe("synced");
      if (order === "before") {
        await fail();
        expect(files.state).toBe("synced");
      }
      expect(await journal.listForWorkspace("ws")).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("does not repeat the text of the partner if the open file was left before it was connected", () => {
    server = new SharedDocument({ clientId: "server", version: 2, content: "Tipp\nstart\n" });
    const files = create({ heldFiles: [held("1", "start\n", "start\n")] });
    files.start([file("1", server.text, 2), file("2", "")], "1");
    files.showFile("2");
    // A replacement in the whole project begins with the current text.
    files.setText("1", "Tipp\nanfang\n");
    expect(files.get("1")!.content).toBe("Tipp\nanfang\n");
  });

  it("asks for updates that were too large for an event", async () => {
    const files = create();
    files.start([file("1", server.text)], null);
    server.setText("lang\n");
    server.receive(2, server.nextUpdates(1));
    expect(files.receive({ fileId: "1", version: 2, updates: [] })).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(files.get("1")).toMatchObject({ content: "lang\n", version: 2, unsent: false });
  });

  it("shares files that are new with the text they have here", async () => {
    const files = create();
    files.start([file("0", "")], null);
    expect(files.isMissing(file("1", ""))).toBe(true);
    expect(files.isMissing(file("2", "", 1, { readOnly: true }))).toBe(false);
    files.update(
      [file("0", ""), file("1", "start\n"), file("2", "", 1, { readOnly: true })],
      [held("1", "start\n", "start\nhier\n")],
      null,
    );
    await files.flush();
    expect(server.text).toBe("start\nhier\n");
    expect(files.list().map(({ fileId }) => fileId)).toEqual(["0", "1"]);
  });
});
