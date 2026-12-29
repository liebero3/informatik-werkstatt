import { mkdtempSync, rmSync } from "node:fs";
import type { ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  OIDE_API_PREFIX,
  type CollabFileStateResponse,
  type CollabSerializedUpdate,
  type FileSaveResponse,
  type RealtimeEvent,
  type WorkspaceDetail,
  type WorkspaceSnapshotRestoreResponse,
} from "@oide/contracts";
import { createApp, type BackendApp } from "../app.js";
import { loadConfigFromEnv } from "../config.js";
import { CollabAuthority, DISCONNECTED_GRACE_MS } from "../realtime/collab-authority.js";

/** Shared and normal saves of one file: whoever writes, nobody's text may disappear. */
describe("Pair sessions and other ways of saving", () => {
  let dir: string;
  let backend: BackendApp;
  let workspaceUrl: string;
  let fileId: string;
  let events: RealtimeEvent[];
  let child: Person;
  let teacher: Person;

  interface Person {
    readonly id: number;
    readonly send: <T>(method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, payload?: object) => Promise<{ status: number; body: T }>;
  }

  async function signIn(username: string, role: "student" | "teacher"): Promise<Person> {
    const login = await backend.app.inject({
      method: "POST",
      url: `${OIDE_API_PREFIX}/auth/dev-login`,
      headers: { host: "127.0.0.1" },
      payload: { username, role, mode: "bearer" },
    });
    const { accessToken, principal } = login.json() as {
      accessToken: string;
      principal: { userId: string };
    };
    return {
      id: Number(principal.userId),
      send: async (method, url, payload) => {
        const response = await backend.app.inject({
          method,
          url: url.startsWith(OIDE_API_PREFIX) ? url : `${workspaceUrl}${url}`,
          headers: { host: "127.0.0.1", authorization: `Bearer ${accessToken}` },
          ...(payload !== undefined ? { payload } : {}),
        });
        return { status: response.statusCode, body: response.json() };
      },
    };
  }

  beforeEach(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "oide-collab-persistence-"));
    backend = createApp(
      loadConfigFromEnv({
        OIDE_DATA_DIR: dir,
        OIDE_DEV_AUTH_ENABLED: "true",
        OIDE_LOG_LEVEL: "silent",
      }),
    );
    child = await signIn("anna", "student");
    teacher = await signIn("hopper", "teacher");
    backend.dbManager.writeTx((db) => {
      const courseId = db
        .prepare("INSERT INTO courses (school_id, slug, title, school_year) VALUES (1, '2026-27/if', 'Q1', '2026/27')")
        .run().lastInsertRowid;
      const enroll = db.prepare("INSERT INTO course_memberships (course_id, user_id, role) VALUES (?, ?, ?)");
      enroll.run(courseId, child.id, "student");
      enroll.run(courseId, teacher.id, "teacher");
      const workspaceId = db
        .prepare("INSERT INTO workspaces (owner_id, course_id, kind, name) VALUES (?, ?, 'python', 'Test')")
        .run(child.id, courseId).lastInsertRowid;
      fileId = String(
        db
          .prepare(
            `INSERT INTO workspace_files (workspace_id, path, name, mime_type, content_text, content_sha256, size_bytes)
             VALUES (?, 'main.py', 'main.py', 'text/plain', 'start\n', ?, 6)`,
          )
          .run(workspaceId, "a".repeat(64)).lastInsertRowid,
      );
      workspaceUrl = `${OIDE_API_PREFIX}/workspaces/${workspaceId}`;
    }, "test:seed");

    // Everybody who has joined also listens to the events.
    vi.spyOn(backend.broker, "hasSubscribers").mockReturnValue(true);
    events = [];
    const publish = backend.broker.publish.bind(backend.broker);
    vi.spyOn(backend.broker, "publish").mockImplementation((topic, event) => {
      if (topic.startsWith("workspace:")) {
        events.push(event);
      }
      return publish(topic, event);
    });
  });

  afterEach(async () => {
    await backend.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const join = (person: Person) => person.send("POST", "/collab/join", {});
  const read = async (person: Person, since?: number) =>
    (
      await person.send<CollabFileStateResponse>(
        "GET",
        `/collab/files/${fileId}/state${since === undefined ? "" : `?since=${since}`}`,
      )
    ).body;
  const readRow = async () =>
    (await child.send<WorkspaceDetail>("GET", "")).body.files.find((file) => file.id === fileId)!;
  /** Types `text` at the end of what the server has. */
  const typeTogether = async (person: Person, text: string) => {
    const { version, content } = await read(person);
    const updates = [{ clientId: `client-${person.id}`, changes: [content.length, [0, ...text.split("\n")]] }];
    return person.send<{ version: number }>("POST", `/collab/files/${fileId}/updates`, { version, updates });
  };
  let seq = 0;
  const saveAlone = (content: string, expectedVersion: number, clientSessionId = "tab-1") =>
    child.send<FileSaveResponse>("PUT", `/files/${fileId}`, {
      content,
      expectedVersion,
      clientSessionId,
      clientSeq: ++seq,
      isKeepalive: false,
    });
  const broadcasts = () =>
    events.filter((event) => event.type === "collab.update") as (RealtimeEvent & {
      version: number;
      updates: CollabSerializedUpdate[];
    })[];

  it("a tip from the teacher does not overwrite what the child saves alone", async () => {
    await join(teacher);
    expect((await read(teacher)).content).toBe("start\n");

    const saved = await saveAlone("start anna\n", 1);
    expect(saved.body).toMatchObject({ outcome: "saved", version: 2, collabActive: true });
    // The teacher's editor gets just the difference.
    expect(broadcasts()).toMatchObject([
      { version: 2, updates: [{ clientId: `tab-1-${seq}`, changes: [5, [0, " anna"], 1] }] },
    ]);
    expect((await typeTogether(teacher, "# Tipp")).status).toBe(200);
    expect(await readRow()).toMatchObject({ content: "start anna\n# Tipp", version: 3 });

    // The child does not know the tip, so its next save must not win silently.
    const conflict = await saveAlone("start anna weiter\n", 2);
    expect(conflict.status).toBe(409);
    expect(conflict.body).toMatchObject({
      outcome: "conflict",
      serverContent: "start anna\n# Tipp",
      collabActive: true,
    });
    expect((await readRow()).content).toBe("start anna\n# Tipp");
  });

  it("whoever joins again gets the work done alone in between", async () => {
    await join(child);
    await typeTogether(child, "zusammen\n");
    // The tab was closed without leaving, so the session still exists.
    const { version } = await readRow();
    await saveAlone("start\nzusammen\nallein\n", version, "tab-2");
    await join(child);
    expect(await read(child)).toMatchObject({
      content: "start\nzusammen\nallein\n",
      version: version + 1,
    });
    await typeTogether(child, "x");
    expect((await readRow()).content).toBe("start\nzusammen\nallein\nx");
  });

  it("an old tab of the same person cannot overwrite the shared result", async () => {
    expect((await saveAlone("start 2\n", 1)).body).toMatchObject({ version: 2 });
    await join(teacher);
    await typeTogether(teacher, "# Hilfe");
    await teacher.send("POST", "/collab/leave");

    const late = await saveAlone("start 2 alt\n", 2);
    expect(late.status).toBe(409);
    expect(late.body).toMatchObject({ outcome: "conflict", serverContent: "start 2\n# Hilfe" });
    expect(late.body.collabActive ?? false).toBe(false);
  });

  it("an accepted update is stored at once, for „Prüfen“ and for the history", async () => {
    await join(child);
    await typeTogether(child, "print(1)\n");
    const stored = backend.dbManager.read(
      (db) =>
        db.prepare("SELECT content_text AS text, version FROM workspace_files WHERE id = ?").get(Number(fileId)),
    );
    expect(stored).toEqual({ text: "start\nprint(1)\n", version: 2 });

    const snapshot = await child.send<{ id: string }>("POST", "/snapshots", {
      kind: "named",
      message: "Stand",
    });
    const { files } = (
      await child.send<{ files: { content: string }[] }>("GET", `/snapshots/${snapshot.body.id}`)
    ).body;
    expect(files[0]!.content).toBe("start\nprint(1)\n");
  });

  it("restoring a version reaches the session, and nothing brings the old text back", async () => {
    const snapshot = await child.send<{ id: string }>("POST", "/snapshots", {
      kind: "named",
      message: "Anfang",
    });
    await join(child);
    await join(teacher);
    await typeTogether(child, "verworfen\n");
    const before = await read(teacher);
    events.length = 0;

    const restored = await child.send<WorkspaceSnapshotRestoreResponse>(
      "POST",
      `/snapshots/${snapshot.body.id}/restore`,
    );
    expect(restored.status).toBe(200);
    expect(broadcasts()).toMatchObject([{ version: before.version + 1 }]);
    expect(events.map(({ type }) => type)).toContain("workspace.files_changed");
    await typeTogether(teacher, "neu\n");
    expect((await readRow()).content).toBe("start\nneu\n");

    // The safety copy contains what was typed last.
    const safety = await child.send<{ files: { content: string }[] }>(
      "GET",
      `/snapshots/${restored.body.safetySnapshotId}`,
    );
    expect(safety.body.files[0]!.content).toBe("start\nverworfen\n");
  });

  it("tells the session about new, renamed and deleted files", async () => {
    await join(teacher);
    const announcements = () =>
      events.filter((event) => event.type === "workspace.files_changed").length;
    const created = await child.send<{ file: { id: string } }>("POST", "/files", {
      path: "helfer.py",
      content: "",
    });
    expect(created.status).toBeLessThan(300);
    expect(announcements()).toBe(1);
    await child.send("PATCH", `/files/${created.body.file.id}`, { path: "hilfe.py" });
    expect(announcements()).toBe(2);
    await child.send("DELETE", `/files/${created.body.file.id}`);
    expect(announcements()).toBe(3);

    // Nobody may learn about hidden tests.
    const hidden = await teacher.send<{ file: { id: string } }>("POST", "/files", {
      path: "geheim.py",
      content: "",
    });
    backend.dbManager.writeTx((db) => {
      db.prepare("UPDATE workspace_files SET is_hidden_test = 1 WHERE id = ?").run(
        Number(hidden.body.file.id),
      );
    }, "test:hide");
    const count = announcements();
    const renamed = await teacher.send("PATCH", `/files/${hidden.body.file.id}`, { path: ".hidden-tests/neu.py" });
    expect(renamed.status).toBe(200);
    expect((await teacher.send("DELETE", `/files/${hidden.body.file.id}`)).status).toBe(200);
    expect(announcements()).toBe(count);
  });

  it("tells the session about files that opening the assignment again brings back", async () => {
    const assignmentId = backend.dbManager.writeTx((db) => {
      const { lastInsertRowid } = db
        .prepare(
          `INSERT INTO assignments (school_id, course_id, slug, title, kind)
           SELECT school_id, id, '2026-27/if/liste', 'Liste', 'python' FROM courses`,
        )
        .run();
      db.prepare("UPDATE workspaces SET assignment_id = ?").run(lastInsertRowid);
      db.prepare("UPDATE workspace_files SET path = 'notizen.txt', name = 'notizen.txt'").run();
      return lastInsertRowid;
    }, "test:assignment");
    await join(teacher);
    const opened = await child.send<WorkspaceDetail>(
      "POST",
      `${OIDE_API_PREFIX}/assignments/${assignmentId}/open`,
    );
    expect(opened.body.files.map((file) => file.path)).toContain("main.py");
    expect(events.map((event) => event.type)).toContain("workspace.files_changed");
  });

  it("shared typing waits until the last of several holds has ended", async () => {
    await join(child);
    const { collabAuthority } = backend;
    const workspaceId = Number(workspaceUrl.split("/").at(-1));
    const first = collabAuthority.holdUpdates(workspaceId);
    const writable = vi.fn();
    void collabAuthority.whenWritable(workspaceId).then(writable);
    const second = collabAuthority.holdUpdates(workspaceId);
    first[Symbol.dispose]();
    await new Promise((resolve) => setImmediate(resolve));
    expect(writable).not.toHaveBeenCalled();
    second[Symbol.dispose]();
    await new Promise((resolve) => setImmediate(resolve));
    expect(writable).toHaveBeenCalledOnce();
  });

  it("answers what was missed since a version, or the whole text", async () => {
    await join(child);
    await typeTogether(child, "a");
    await typeTogether(child, "b");
    const recent = await read(child, 2);
    expect(recent).toMatchObject({
      version: 3,
      content: "start\nab",
      updates: [{ changes: [7, [0, "b"]] }],
    });
    expect((await read(child, 3)).updates).toEqual([]);
    expect((await read(child)).updates).toBeUndefined();

    const stale = await child.send<{ details: object }>("POST", `/collab/files/${fileId}/updates`, {
      version: 1,
      updates: [{ clientId: "late", changes: [6, [0, "c"]] }],
    });
    expect(stale.status).toBe(409);
    expect(stale.body.details).toMatchObject({
      serverVersion: 3,
      missedUpdates: [{ changes: [6, [0, "a"]] }, { changes: [7, [0, "b"]] }],
    });
    expect((await child.send("GET", `/collab/files/${fileId}/state?since=abc`)).status).toBe(400);
  });

  it("takes a long pasted text and many updates at once", async () => {
    await join(child);
    const pasted = Array.from({ length: 700 }, (_, i) => `wert_${i} = ${i}`);
    const { version, content } = await read(child);
    const updates: CollabSerializedUpdate[] = [
      { clientId: "a", changes: [content.length, [0, ...pasted, ""]] },
    ];
    let { length } = `${content}${pasted.join("\n")}\n`;
    for (let i = 0; i < 100; i += 1) {
      updates.push({ clientId: "a", changes: [length, [0, "x"]] });
      length += 1;
    }
    const pushed = await child.send("POST", `/collab/files/${fileId}/updates`, { version, updates });
    expect(pushed.status, JSON.stringify(pushed.body)).toBe(200);
    expect((await readRow()).content).toBe(`start\n${pasted.join("\n")}\n${"x".repeat(100)}`);
  });

  it("„nicht zeigen“ protects shared work from the beamer as well", async () => {
    const toBeamers = vi.spyOn(backend.broker, "publishToCourseBeamers");
    const optOut = async () =>
      (await child.send<WorkspaceDetail>("GET", "")).body.showcaseOptOut;
    await join(child);
    await typeTogether(child, "# nicht zeigen\n");
    expect(await optOut()).toBe(false);

    const { version, content } = await read(child);
    const updates = [{ clientId: "a", changes: [[0, "# nicht zeigen", ""], content.length] }];
    await child.send("POST", `/collab/files/${fileId}/updates`, { version, updates });
    expect(await optOut()).toBe(true);
    const event = expect.objectContaining({ type: "beamer.optout", optedOut: true });
    expect(events).toContainEqual(event);
    expect(toBeamers).toHaveBeenCalledExactlyOnceWith(expect.any(Number), event);

    // Said once is enough.
    await typeTogether(child, "x");
    expect(toBeamers).toHaveBeenCalledOnce();
  });

  it("does not keep or send around large updates without end", async () => {
    await join(child);
    let { version, content } = await read(child);
    const first = version;
    const large = "x".repeat(200_000);
    for (let i = 0; i < 10; i += 1) {
      const updates = [{ clientId: "a", changes: [[content.length, large]] }];
      const pushed = await child.send("POST", `/collab/files/${fileId}/updates`, { version, updates });
      expect(pushed.status).toBe(200);
      version += 1;
      content = large;
    }
    expect(broadcasts()).toHaveLength(10);
    expect(broadcasts().every(({ updates }) => updates.length === 0)).toBe(true);
    expect((await read(child, version - 2)).updates).toHaveLength(2);
    expect(await read(child, first)).toMatchObject({ version, content: large });
    expect((await read(child, first)).updates).toBeUndefined();
  });

  it("tells the session if a file was replaced in a way it cannot follow", async () => {
    await join(child);
    backend.dbManager.writeTx((db) => {
      db.prepare("UPDATE workspace_files SET content_text = 'neu', version = 500 WHERE id = ?").run(
        Number(fileId),
      );
    }, "test:replace");
    expect(await read(child)).toMatchObject({ version: 500, content: "neu" });
    expect(broadcasts()).toMatchObject([{ version: 500, updates: [] }]);
  });

  it("does not hand the text of a locked file to somebody who still has unsent text", async () => {
    await join(child);
    await typeTogether(child, "a");
    backend.dbManager.writeTx((db) => {
      db.prepare(
        "UPDATE workspace_files SET content_text = 'fertig', version = 3, is_locked = 1 WHERE id = ?",
      ).run(Number(fileId));
    }, "test:lock");
    const locked = { status: 403, body: { code: "file_locked" } };
    const url = `/collab/files/${fileId}`;
    const updates = [{ clientId: "c", changes: [7, [0, "b"]] }];
    expect(await child.send("POST", `${url}/updates`, { version: 2, updates })).toMatchObject(locked);
    expect(await child.send("GET", `${url}/state?since=2`)).toMatchObject(locked);
    expect(await read(child)).toMatchObject({ content: "fertig", version: 3 });
    await child.send("POST", "/collab/leave", {});
    expect(await child.send("GET", `${url}/state?since=2`)).toMatchObject(locked);
  });

  it("tells which page has saved something, so that this page does not repeat its text", async () => {
    // The page `tab-1` never sees this answer.
    await saveAlone("start a\n", 1);
    const lost = `tab-1-${seq}`;
    await join(teacher);
    await typeTogether(teacher, "b");
    const state = await read(child, 1);
    expect(state.start).toEqual({ clientId: lost, version: 2, content: "start a\n" });
    expect(state.updates).toMatchObject([{ clientId: `client-${teacher.id}` }]);
    expect((await read(child, 2)).start).toBeUndefined();

    // Whoever changes the file in another way does not go on under the name of the page.
    await saveAlone("start a\nbc", 3);
    backend.dbManager.writeTx(
      (db) =>
        db
          .prepare("UPDATE workspace_files SET content_text = 'x', content_sha256 = ?, version = 5 WHERE id = ?")
          .run("b".repeat(64), Number(fileId)),
      "test:replace",
    );
    expect((await read(child, 3)).updates!.map(({ clientId }) => clientId)).toEqual([
      `tab-1-${seq}`,
      "server",
    ]);
  });

  it("whoever disappears before opening the stream has left as well", async () => {
    vi.mocked(backend.broker.hasSubscribers).mockRestore();
    const present = async () => (await read(child)).participants.length;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await join(teacher);
      await vi.advanceTimersByTimeAsync(DISCONNECTED_GRACE_MS / 2);
      expect(await present()).toBe(1);
      // Joining again gives the page the whole time once more.
      await join(teacher);
      await vi.advanceTimersByTimeAsync(DISCONNECTED_GRACE_MS - 1);
      expect(await present()).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(await present()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("whoever has lost the connection for longer has left", async () => {
    vi.mocked(backend.broker.hasSubscribers).mockRestore();
    const listen = (person: Person) =>
      backend.broker.subscribe({
        ownerKey: `user:${person.id}`,
        topics: [workspaceUrl.replace(/.*\//, "workspace:")],
        res: Object.assign(new PassThrough(), { writeHead: () => {} }) as unknown as ServerResponse,
      });
    const present = async () =>
      (await read(child)).participants.map(({ userId }) => Number(userId)).sort();
    await join(child);
    await join(teacher);
    const childTab = listen(child);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      listen(teacher).close();
      await vi.advanceTimersByTimeAsync(DISCONNECTED_GRACE_MS / 2);
      const teacherTab = listen(teacher);
      await vi.advanceTimersByTimeAsync(DISCONNECTED_GRACE_MS);
      expect(await present()).toEqual([child.id, teacher.id].sort());

      teacherTab.close();
      await vi.advanceTimersByTimeAsync(DISCONNECTED_GRACE_MS);
      expect(await present()).toEqual([child.id]);
      expect(events.at(-1)).toMatchObject({ type: "collab.participants", hasTeacherGuest: false });

      childTab.close();
      await vi.advanceTimersByTimeAsync(DISCONNECTED_GRACE_MS);
      expect(await present()).toEqual([]);

      // After a restart of the server only the database knows who was there.
      await join(teacher);
      const { broker, casStore, dbManager } = backend;
      const restarted = new CollabAuthority({ broker, casStore, dbManager });
      const workspaceId = Number(workspaceUrl.split("/").at(-1));
      expect(restarted.getFileState(workspaceId, Number(fileId)).participants).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(DISCONNECTED_GRACE_MS);
      expect(restarted.getFileState(workspaceId, Number(fileId)).participants).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("passes on the last cursor position although it follows quickly", async () => {
    await join(child);
    for (const position of [1, 2, 5]) {
      await child.send("POST", "/collab/presence", { fileId, anchor: position, head: position });
    }
    const positions = () =>
      events.flatMap((event) => (event.type === "collab.presence" ? [event.head] : []));
    await vi.waitFor(() => expect(positions()).toEqual([1, 5]));
  });
});
