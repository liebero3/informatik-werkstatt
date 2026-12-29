import { MemoryOnlyDirtyJournal, type TrackedFileSnapshot } from "@oide/client-core";
import type { CollabSerializedUpdate, WorkspaceFile } from "@oide/contracts";
import { SharedDocument } from "@oide/ui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  JOURNAL_WAIT_MS,
  QUIET_MS,
  SharedFileSet,
  type SharedFileSetOptions,
} from "./shared-file-set.js";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const file = (id: string, content: string, version = 1, changes: Partial<WorkspaceFile> = {}) =>
  ({ id, path: `${id}.py`, content, version, ...changes }) as WorkspaceFile;
/** The files as they were open before the session, if they differ from the server. */
const alone = () => undefined;
const held =
  (fileId: string, savedContent: string, content: string, expectedVersion = 1) =>
  (askedId: string) =>
    askedId === fileId
      ? ({
          savedContent,
          content,
          expectedVersion,
          clientSeq: 3,
          dirty: savedContent !== content,
          formerOrigins: [],
        } as unknown as TrackedFileSnapshot)
      : undefined;
const createServer = (version: number, content: string) =>
  new SharedDocument({
    origin: { clientSessionId: "server", clientSeq: 0 },
    version,
    content,
  });

describe("SharedFileSet", () => {
  /** What the server has of the file "1". */
  let server: SharedDocument;
  let pushes: { version: number; updates: CollabSerializedUpdate[] }[];
  let status: number;
  /** Refuses questions for the current state as well. */
  let stateAnswer: Response | null;
  const journal = new MemoryOnlyDirtyJournal();

  const create = (options: Partial<SharedFileSetOptions> = {}) =>
    new SharedFileSet({
      workspaceId: "ws",
      clientSessionId: "own",
      journal,
      rejoin: async () => false,
      apiFetch: async (path, init) => {
        if (path.includes("/state?")) {
          return stateAnswer?.clone() ?? json({ version: server.version, content: server.text });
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
    server = createServer(1, "start\n");
    pushes = [];
    status = 200;
    stateAnswer = null;
  });
  afterEach(async () => {
    vi.useRealTimers();
    await journal.delete("ws", "1");
  });

  it("merges what was typed before the session and is not saved yet", async () => {
    server = createServer(5, "Tipp\nstart\n");
    const texts: string[] = [];
    const files = create({ onTextChange: (_fileId, content) => texts.push(content) });
    files.share([file("1", server.text, 5)], held("1", "start\n", "start\nvorher\n"));
    expect(files.get("1")).toMatchObject({ unsent: true, content: "start\nvorher\n" });
    expect(files.state).toBe("pending");
    files.setText("1", "start\nvorher\nwaehrend\n");
    await vi.advanceTimersByTimeAsync(0);
    expect(server.text).toBe("Tipp\nstart\nvorher\nwaehrend\n");
    expect(texts.at(-1)).toBe(server.text);
    expect(files.state).toBe("synced");
  });

  it("keeps an own save that the loaded files do not contain yet", async () => {
    server = createServer(2, "start\nneu\n");
    const files = create();
    files.share([file("1", "start\n", 1)], held("1", "start\nneu\n", "start\nneu\n", 2));
    expect(files.get("1")).toMatchObject({ content: "start\nneu\n", version: 2, unsent: false });
  });

  it("leaves files alone that the server does not share", () => {
    const files = create();
    files.share(
      [
        file("1", "start\n", 2, { readOnly: true }),
        file("2", "", 1, { hiddenFromStudents: true }),
      ],
      held("1", "start\n", "start\nmeins\n"),
    );
    // Whoever saves the text alone goes on being responsible for it.
    expect(files.list()).toEqual([]);
    expect(files.get("1")).toBeUndefined();
  });

  it("has typed text in the journal before it is sent, because the page may be closed", async () => {
    const written = Promise.withResolvers<void>();
    const apiFetch = vi.fn<SharedFileSetOptions["apiFetch"]>(() => new Promise(() => {}));
    const files = create({
      apiFetch,
      journal: {
        put: async (entry) => {
          await written.promise;
          await journal.put(entry);
        },
        delete: async () => {},
      },
    });
    files.share([file("1", server.text)], held("1", "start\n", "start\n"));
    files.setText("1", "start\nneu\n");
    await vi.advanceTimersByTimeAsync(JOURNAL_WAIT_MS / 2);
    expect(apiFetch).not.toHaveBeenCalled();
    written.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(apiFetch).toHaveBeenCalledOnce();
    files.setText("1", "start\nneu\ndanach\n");
    await vi.advanceTimersByTimeAsync(0);
    expect(await journal.listForWorkspace("ws")).toMatchObject([
      { content: "start\nneu\ndanach\n", clientSessionId: "own", clientSeq: 5 },
    ]);
    files.close();
    expect(await journal.listForWorkspace("ws")).toHaveLength(1);
  });

  it("sends the text even if the browser blocks its storage", async () => {
    const files = create({
      journal: { put: () => new Promise(() => {}), delete: () => new Promise(() => {}) },
    });
    files.share([file("1", server.text)], alone);
    files.setText("1", "start!\n");
    await vi.advanceTimersByTimeAsync(JOURNAL_WAIT_MS);
    expect(server.text).toBe("start!\n");
    expect(files.state).toBe("synced");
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
      files.share([file("1", server.text)], alone);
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
    files.share([file("1", server.text)], alone);
    isLocked = true;
    files.setText("1", "start\nmeins\n");
    await vi.advanceTimersByTimeAsync(0);
    expect(onFilesChanged).toHaveBeenCalledOnce();
    expect(files.get("1")).toMatchObject({ content: "start\nmeins\n", unsent: true });
    expect(files.state).toBe("refused");

    await vi.advanceTimersByTimeAsync(60_000);
    expect(files.state).toBe("refused");

    // Saving again and coming back after a break give the page another chance to keep the text.
    await files.flush();
    expect(onFilesChanged).toHaveBeenCalledTimes(2);
    await files.catchUpAll();
    expect(onFilesChanged).toHaveBeenCalledTimes(3);

    // The page has read the locked file, which must not start all of this again.
    apiFetch.mockClear();
    files.share([file("1", "fertig\n", 2, { readOnly: true })], alone);
    await vi.advanceTimersByTimeAsync(0);
    expect(apiFetch).not.toHaveBeenCalled();
    expect(files.get("1")).toMatchObject({ content: "start\nmeins\n" });
  });

  it("the editor of a file that has left the session does not bring its text back", () => {
    const onTextChange = vi.fn();
    const files = create({ onTextChange });
    files.share([file("1", server.text)], alone);
    const document = files.getDocument("1")!;
    const view = {} as Parameters<SharedDocument["connectView"]>[0];
    document.connectView(view);
    files.remove("1");
    document.disconnectView(view);
    expect(onTextChange).not.toHaveBeenCalled();
  });

  it("sends everything that is waiting as one update", async () => {
    const files = create();
    files.share([file("1", server.text)], alone);
    status = 503;
    files.setText("1", `${"zeile\n".repeat(2_000)}start\n`);
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 300; i += 1) {
      files.setText("1", `${files.get("1")!.content}x`);
    }
    status = 200;
    await files.flush();
    expect(pushes.map(({ updates }) => updates.length)).toEqual([1]);
    expect(server.text).toBe(files.get("1")!.content);
    expect(server.text).toHaveLength(6 * 2_001 + 300);
  });

  it.each([
    [401, "retrying"],
    [503, "retrying"],
    [429, "retrying"],
    [400, "refused"],
    [413, "refused"],
  ])("HTTP %i is shown as %s and the text goes into the journal", async (code, state) => {
    const files = create();
    files.share([file("1", server.text)], alone);
    status = code;
    files.setText("1", "start!\n");
    await vi.advanceTimersByTimeAsync(0);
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
    server = createServer(2, "Tipp\nstart\n");
    const files = create();
    files.share([file("1", server.text, 2)], (fileId) => ({
      ...held("1", "start\n", content)(fileId)!,
      dirty: true,
    }));
    expect(files.get("1")).toMatchObject({ unsent: true });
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
    files.share([file("1", server.text)], alone);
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
      files.share([file("1", server.text)], alone);
      files.setText("1", "start!\n");
      const updates = [files.getDocument("1")!.nextUpdate()];
      await vi.advanceTimersByTimeAsync(0);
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
      expect(files.state).toBe("synced");
      expect(onStateChange).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(QUIET_MS);
      expect(onStateChange).toHaveBeenCalledOnce();
      if (order === "before") {
        await fail();
        expect(files.state).toBe("synced");
        await vi.advanceTimersByTimeAsync(QUIET_MS);
      }
      expect(await journal.listForWorkspace("ws")).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("asks for updates that were too large for an event", async () => {
    const files = create();
    files.share([file("1", server.text)], alone);
    server.setText("lang\n");
    server.receive(2, [server.nextUpdate()]);
    expect(files.receive({ fileId: "1", version: 2, updates: [] })).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(files.get("1")).toMatchObject({ content: "lang\n", version: 2, unsent: false });
  });

  describe("if asking for newer text fails", () => {
    it.each([
      ["the server is overloaded", json({ code: "overloaded" }, 503)],
      ["a network answers with its login page", new Response("<html>")],
    ])("goes on by itself and sends what is waiting (%s)", async (_name, answer) => {
      server = createServer(2, "Tipp\nstart\n");
      stateAnswer = answer;
      const files = create();
      files.share([file("1", server.text, 2)], held("1", "start\n", "start\nmeins\n"));
      await vi.advanceTimersByTimeAsync(0);
      expect(files.state).toBe("retrying");
      expect(files.get("1")).toMatchObject({ unsent: true, failed: true });

      stateAnswer = null;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(server.text).toBe("Tipp\nstart\nmeins\n");
      expect(files.state).toBe("synced");
    });

    it("tries again even if something asks for it at the moment it fails", async () => {
      for (let delay = 0; delay < 12; delay += 1) {
        server = createServer(2, "Tipp\\nstart\\n");
        stateAnswer = json({ code: "overloaded" }, 503);
        const files = create();
        files.share([file("1", server.text, 2)], held("1", "start\\n", "start\\nmeins\\n"));
        for (let tick = 0; tick < delay; tick += 1) {
          await Promise.resolve();
        }
        void files.catchUpAll();
        stateAnswer = delay % 2 === 0 ? null : stateAnswer;
        await vi.advanceTimersByTimeAsync(0);
        stateAnswer = null;
        await vi.advanceTimersByTimeAsync(60_000);
        expect(files.state, `after ${delay} microtasks`).toBe("synced");
        expect(server.text).toBe("Tipp\\nstart\\nmeins\\n");
      }
    });

    it.each([
      ["exam_collab_forbidden", "start\\nmeins\\n"],
      ["collab_course_forbidden", "start\\n"],
    ])("does not ask forever if the server does not want it (%s)", async (code, content) => {
      stateAnswer = json({ code }, 403);
      const files = create();
      files.share([file("1", "Tipp\\n", 2)], held("1", "start\\n", content));
      await vi.advanceTimersByTimeAsync(0);
      expect(files.state).toBe("refused");

      const answered = vi.spyOn(stateAnswer, "clone");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(answered).not.toHaveBeenCalled();
    });

    it("joins again if the server has ended the participation", async () => {
      server = createServer(2, "Tipp\\nstart\\n");
      stateAnswer = json({ code: "collab_not_joined" }, 403);
      const rejoin = vi.fn(async () => {
        stateAnswer = null;
        return true;
      });
      const files = create({ rejoin });
      files.share([file("1", server.text, 2)], held("1", "start\\n", "start\\nmeins\\n"));
      await vi.advanceTimersByTimeAsync(0);
      expect(rejoin).toHaveBeenCalledTimes(1);
      expect(server.text).toBe("Tipp\\nstart\\nmeins\\n");
    });

    it("does not call an old text up to date, but asks again", async () => {
      const files = create();
      files.share([file("1", server.text)], alone);
      server.setText("lang\n");
      server.receive(2, [server.nextUpdate()]);
      stateAnswer = json({ code: "overloaded" }, 503);
      files.receive({ fileId: "1", version: 2, updates: [] });
      await vi.advanceTimersByTimeAsync(0);
      expect(files.state).toBe("retrying");
      // Nothing typed here is in danger.
      expect(files.get("1")).toMatchObject({ unsent: false, failed: false });

      stateAnswer = null;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(files.state).toBe("synced");
      expect(files.get("1")).toMatchObject({ content: "lang\n" });
    });

    it.each(["file_locked", "file_not_found"])(
      "says so if the text can only be kept as another file (%s)",
      async (code) => {
        stateAnswer = json({ code }, 403);
        const onFilesChanged = vi.fn();
        const files = create({ onFilesChanged });
        files.share([file("1", "Tipp\n", 2)], held("1", "start\n", "start\nmeins\n"));
        await vi.advanceTimersByTimeAsync(0);
        expect(files.state).toBe("refused");
        expect(files.get("1")).toMatchObject({ unsent: true, failed: true });
        expect(onFilesChanged).toHaveBeenCalledTimes(1);

        await files.flush();
        expect(onFilesChanged).toHaveBeenCalledTimes(2);
        expect(pushes).toEqual([]);
      },
    );
  });

  it("shares files that are new with the text they have here", async () => {
    const files = create();
    files.share([file("0", "")], alone);
    expect(files.receive({ fileId: "1", version: 1, updates: [] })).toBe(false);
    files.share(
      [file("0", ""), file("1", "start\n")],
      held("1", "start\n", "start\nhier\n"),
    );
    await files.flush();
    expect(server.text).toBe("start\nhier\n");
    expect(files.list().map(({ fileId }) => fileId)).toEqual(["0", "1"]);
  });
});
