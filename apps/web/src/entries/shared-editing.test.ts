import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AuthClient,
  KeepaliveBudgetScheduler,
  MemoryOnlyDirtyJournal,
  SaveEngine,
  type DirtyJournalEntry,
} from "@oide/client-core";
import {
  OIDE_API_PREFIX,
  type RealtimeEvent,
  type WorkspaceDetail,
  type WorkspaceFile,
  type WorkspaceFileMutationResponse,
} from "@oide/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { createApp, type BackendApp } from "../../../backend/dist/app.js";
import { loadConfigFromEnv } from "../../../backend/dist/config.js";
import { readSaveState } from "./save-status.js";
import { SharedFileSet, type ApiFetchLike } from "./shared-file-set.js";
import { createCopyStore, pickInitialFile, refreshTaskFiles } from "./task-file-refresh.js";
import { readUnsavedText, withUnsavedText } from "./unsaved-text.js";

/**
 * Several people edit the same files on the real server through a bad network. Everybody types
 * signs that nobody else types, so a lost or doubled one is easy to find. The numbers are the same
 * for the same seed, but the server really works, so the order of events can differ a little.
 */

const START_TEXT = Array.from({ length: 8 }, (_, i) => `zeile ${i} xxxxxxxx`).join("\n");
const FIRST_SIGN = 0xe000;
const TEACHER_TEXT = "Vorlage der Lehrkraft\n";

function createRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface User {
  readonly id: number;
  /** Sends requests as this user, without any network problems. */
  readonly fetch: ApiFetchLike;
}

interface StoredFile {
  readonly id: string;
  readonly path: string;
  readonly text: string;
  readonly isLocked: boolean;
}

class School {
  readonly backend: BackendApp;
  private readonly dir = mkdtempSync(path.join(os.tmpdir(), "oide-shared-editing-"));
  workspaceId = "";
  /** Every sign that was part of a file on the server at some time. */
  readonly received = new Set<string>();

  constructor() {
    this.backend = createApp(
      loadConfigFromEnv({
        OIDE_DATA_DIR: this.dir,
        OIDE_DEV_AUTH_ENABLED: "true",
        OIDE_LOG_LEVEL: "silent",
      }),
    );
  }

  async close(): Promise<void> {
    await this.backend.close();
    rmSync(this.dir, { recursive: true, force: true });
  }

  async signIn(username: string, role: "student" | "teacher"): Promise<User> {
    const login = await this.backend.app.inject({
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
      fetch: async (url, init) => {
        const response = await this.backend.app.inject({
          method: (init?.method ?? "GET") as "GET",
          url,
          headers: {
            host: "127.0.0.1",
            authorization: `Bearer ${accessToken}`,
            ...(init?.body != null ? { "content-type": "application/json" } : {}),
          },
          ...(init?.body != null ? { payload: String(init.body) } : {}),
        });
        if (init?.method !== undefined) {
          this.remember();
        }
        return new Response(response.body, { status: response.statusCode });
      },
    };
  }

  createWorkspace(ownerId: number, teacherId: number, paths: readonly string[]): void {
    this.backend.dbManager.writeTx((db) => {
      const courseId = db
        .prepare("INSERT INTO courses (school_id, slug, title, school_year) VALUES (1, '2026-27/if', 'Q1', '2026/27')")
        .run().lastInsertRowid;
      const join = db.prepare("INSERT INTO course_memberships (course_id, user_id, role) VALUES (?, ?, ?)");
      join.run(courseId, ownerId, "student");
      join.run(courseId, teacherId, "teacher");
      const workspaceId = db
        .prepare("INSERT INTO workspaces (owner_id, course_id, kind, name) VALUES (?, ?, 'python', 'Test')")
        .run(ownerId, courseId).lastInsertRowid;
      const insert = db.prepare(
        `INSERT INTO workspace_files (workspace_id, path, name, mime_type, content_text, content_sha256, size_bytes)
         VALUES (?, ?, ?, 'text/plain', ?, ?, ?)`,
      );
      for (const filePath of paths) {
        insert.run(workspaceId, filePath, filePath, START_TEXT, "a".repeat(64), START_TEXT.length);
      }
      this.workspaceId = String(workspaceId);
    }, "test:seed");
  }

  get url(): string {
    return `${OIDE_API_PREFIX}/workspaces/${this.workspaceId}`;
  }

  get files(): readonly StoredFile[] {
    return this.backend.dbManager
      .read(
        (db) =>
          db
            .prepare(
              "SELECT id, path, content_text AS text, is_locked FROM workspace_files WHERE workspace_id = ? ORDER BY id",
            )
            .all(Number(this.workspaceId)) as unknown as { id: number; path: string; text: string; is_locked: number }[],
      )
      .map(({ id, is_locked, ...file }) => ({ ...file, id: String(id), isLocked: is_locked === 1 }));
  }

  private remember(): void {
    for (const { text } of this.files) {
      signsIn(text).forEach((sign) => this.received.add(sign));
    }
  }

  /**
   * Like a new version of the assignment: the file is deleted, or it gets the text of the teacher
   * and is locked. Returns the signs the server had in it.
   */
  replaceFile(fileId: string, how: "deletion" | "lock"): readonly string[] {
    const lost = signsIn(this.files.find((file) => file.id === fileId)!.text);
    this.backend.dbManager.writeTx((db) => {
      if (how === "deletion") {
        db.prepare("DELETE FROM workspace_files WHERE id = ?").run(Number(fileId));
      } else {
        db.prepare(
          `UPDATE workspace_files
              SET content_text = ?, content_sha256 = ?, version = version + 1, is_locked = 1,
                  last_save_session_id = NULL, last_save_client_seq = 0, last_save_hash = NULL
            WHERE id = ?`,
        ).run(TEACHER_TEXT, "b".repeat(64), Number(fileId));
      }
    }, "test:replace");
    this.backend.collabAuthority.followWorkspace(Number(this.workspaceId), { fileListChanged: true });
    return lost;
  }

  /** Passes on the events of the workspace. */
  onEvent(listener: (event: RealtimeEvent) => void): void {
    const { broker } = this.backend;
    const publish = broker.publish.bind(broker);
    broker.publish = (topic, event) => {
      if (topic === `workspace:${this.workspaceId}`) {
        listener(event);
      }
      return publish(topic, event);
    };
    // Whoever has joined also counts as connected.
    broker.hasSubscribers = () => true;
  }
}

const signsIn = (text: string): string[] =>
  [...text].filter((sign) => sign.charCodeAt(0) >= FIRST_SIGN);

/** The storage of a browser: what it has not finished when the page is closed is lost. */
class SlowJournal extends MemoryOnlyDirtyJournal {
  private isOpen = true;

  constructor(private readonly stored: MemoryOnlyDirtyJournal) {
    super();
  }

  close(): void {
    this.isOpen = false;
  }

  private async afterAWhile<T>(act: () => Promise<T>): Promise<T> {
    await pause(1);
    return this.isOpen ? act() : new Promise<T>(() => {});
  }

  override readonly put = (entry: DirtyJournalEntry) =>
    this.afterAWhile(() => this.stored.put(entry));
  override readonly delete = (workspaceId: string, fileId: string) =>
    this.afterAWhile(() => this.stored.delete(workspaceId, fileId));
  override readonly listForWorkspace = (workspaceId: string) =>
    this.stored.listForWorkspace(workspaceId);
}

interface World {
  readonly random: () => number;
  readonly chance: (probability: number) => boolean;
  /** A whole number from 0 up to `max`. */
  readonly pick: (max: number) => number;
  /** Each typed sign and the path of the file it was typed in. */
  readonly typed: Map<string, string>;
  readonly violations: string[];
  readonly happened: Map<string, number>;
  isNetworkBad: boolean;
}

/**
 * One open page, put together like in `ide.tsx`: a file is saved alone or by the pair session,
 * and the list of files is brought in line with the server now and then.
 */
class Page {
  private files: readonly WorkspaceFile[] = [];
  private openId: string | null = null;
  private readonly engine: SaveEngine;
  private shared: SharedFileSet | null = null;
  private joining: Promise<void> | null = null;
  private refreshing: Promise<void> = Promise.resolve();
  private delivery: Promise<void> = Promise.resolve();
  private isConnected = true;
  private isClosed = false;
  private readonly journal: SlowJournal;

  constructor(
    private readonly school: School,
    private readonly world: World,
    readonly user: User,
    storage: MemoryOnlyDirtyJournal,
  ) {
    this.journal = new SlowJournal(storage);
    this.engine = new SaveEngine({
      sharedDevice: false,
      authClient: new AuthClient(),
      dirtyJournal: this.journal,
      keepaliveScheduler: new KeepaliveBudgetScheduler(),
      debounceMs: 8,
      fetch: (url, init) => this.fetch(String(url), init),
      onSaved: ({ collabActive }) => void (collabActive && this.join()),
      onConflict: () => {
        this.count("conflict");
        void this.join();
      },
      onError: ({ httpStatus }) => {
        if (httpStatus === 403 || httpStatus === 404) {
          void this.refresh();
        }
      },
    });
  }

  private count(event: string): void {
    this.world.happened.set(event, (this.world.happened.get(event) ?? 0) + 1);
  }

  /** Requests are late or get lost, and so do answers. After the page is closed none arrives. */
  private readonly fetch: ApiFetchLike = async (url, init) => {
    const { random, chance } = this.world;
    const travel = async (what: string): Promise<void> => {
      if (this.world.isNetworkBad) {
        await pause(random() * 12);
        if (chance(0.12)) {
          this.count(`lost ${what}`);
          throw new TypeError("Failed to fetch");
        }
      }
    };
    await travel("request");
    if (this.world.isNetworkBad && url.endsWith("/collab/join") && chance(0.3)) {
      this.count("failed join");
      return new Response("{}", { status: chance(0.5) ? 503 : 409 });
    }
    const response = await this.user.fetch(url, init);
    await travel("answer");
    return this.isClosed ? new Promise<Response>(() => {}) : response;
  };

  private async load(): Promise<WorkspaceDetail> {
    const response = await this.fetch(this.school.url);
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    return (await response.json()) as WorkspaceDetail;
  }

  async open(): Promise<void> {
    const loaded = (await (await this.user.fetch(this.school.url)).json()) as WorkspaceDetail;
    const unsaved = await readUnsavedText(this.journal, loaded);
    this.files = withUnsavedText(loaded, unsaved).files;
    const { id: workspaceId } = loaded;
    for (const file of this.files) {
      const item = unsaved.find(({ fileId }) => fileId === file.id);
      this.engine.registerFile({
        workspaceId,
        fileId: file.id,
        content: item?.savedContent ?? file.content,
        version: file.version,
        ...(item !== undefined ? { formerOrigins: item.formerOrigins } : {}),
      });
      if (item !== undefined) {
        this.count("text from the journal");
        this.engine.markDirty(workspaceId, file.id, item.content);
      }
    }
    this.openId = pickInitialFile(this.files, "python")?.id ?? null;
  }

  /** All signs that are visible here. */
  get signs(): readonly string[] {
    return this.files.flatMap(({ content }) => signsIn(content));
  }

  get isTogether(): boolean {
    return this.shared !== null;
  }

  join(): Promise<void> {
    this.joining ??= this.startSession()
      .catch(() => {})
      .finally(() => {
        this.joining = null;
      });
    return this.joining;
  }

  private async startSession(): Promise<void> {
    if (this.shared !== null || this.isClosed) {
      return;
    }
    const { workspaceId } = this.school;
    const enter = async () =>
      (await this.fetch(`${this.school.url}/collab/join`, { method: "POST", body: "{}" })).ok;
    if (!(await enter())) {
      return;
    }
    const { files } = await this.load();
    if (this.isClosed) {
      return;
    }
    const shared: SharedFileSet = new SharedFileSet({
      workspaceId,
      clientSessionId: this.engine.clientSessionId,
      apiFetch: this.fetch,
      journal: this.journal,
      rejoin: () => enter().catch(() => false),
      retryDelayMs: 10,
      onTextChange: (fileId, content) => {
        if (this.shared === shared) {
          this.changeText(fileId, content);
        }
      },
      onFilesChanged: () => void this.refresh(),
    });
    this.shared = shared;
    this.count("session");
    const openIds = new Set(this.files.map(({ id }) => id));
    this.shareFiles(files.filter(({ id }) => openIds.has(id)));
    void this.refresh();
  }

  private shareFiles(files: readonly WorkspaceFile[]): void {
    if (this.shared !== null) {
      this.shared.share(files, (id) => this.engine.getFileState(this.school.workspaceId, id));
      this.engine.setSharedFiles(this.shared);
    }
  }

  leave(): void {
    if (this.shared !== null) {
      this.count("leave");
      const { shared } = this;
      this.shared = null;
      this.engine.takeBackSharedFiles();
      shared.close();
      void this.fetch(`${this.school.url}/collab/leave`, { method: "POST" }).catch(() => {});
    }
  }

  /** The browser closes the page without any warning. */
  close(): void {
    this.isClosed = true;
    this.journal.close();
    this.engine.setSharedFiles(null);
    this.shared?.close();
    this.engine.dispose();
  }

  receive(event: RealtimeEvent): void {
    if (!this.isConnected || this.isClosed) {
      return;
    }
    // Late, but in order, as in one stream.
    this.delivery = this.delivery.then(async () => {
      await pause(this.world.isNetworkBad ? this.world.random() * 10 : 0);
      if (this.shared === null) {
        return;
      }
      if (
        event.type === "workspace.files_changed" ||
        (event.type === "collab.update" && !this.shared.receive(event))
      ) {
        void this.refresh();
      }
    });
  }

  setConnected(isConnected: boolean): void {
    const isBack = isConnected && !this.isConnected;
    this.isConnected = isConnected;
    if (isBack) {
      this.count("reconnect");
      void this.refresh();
      void this.shared?.catchUpAll();
    }
  }

  private refresh(): Promise<void> {
    this.refreshing = this.refreshing.then(() => this.refreshFiles()).catch(() => {});
    return this.refreshing;
  }

  private async refreshFiles(): Promise<void> {
    const { workspaceId } = this.school;
    const requestedIds = new Set(this.files.map(({ id }) => id));
    const { files } = await this.load();
    await refreshTaskFiles({
      workspaceId,
      server: files,
      requestedIds,
      saveEngine: this.engine,
      readFiles: () => this.files,
      show: (shown) => {
        this.files = shown;
        if (!shown.some(({ id }) => id === this.openId)) {
          this.openId = pickInitialFile(shown, "python")?.id ?? null;
        }
      },
      storeCopy: async (copyPath, content) => {
        const copy = await createCopyStore(this.fetch, workspaceId)(copyPath, content);
        if (typeof copy === "object") {
          this.count("rescued copy");
        }
        return copy;
      },
      isStillOpen: () => !this.isClosed,
    });
    this.shareFiles(files);
  }

  private changeText(fileId: string, content: string): void {
    this.files = this.files.map((file) => (file.id === fileId ? { ...file, content } : file));
  }

  /** One key in the open file. */
  type(): void {
    const { chance, pick, typed } = this.world;
    const own = this.files.filter(({ readOnly }) => readOnly !== true);
    if (chance(0.15) && own.length > 0) {
      this.openId = own[pick(own.length - 1)]!.id;
    }
    const file = own.find(({ id }) => id === this.openId);
    if (file === undefined) {
      return;
    }
    const { content } = file;
    // Often close to where the others type.
    const at = chance(0.5) ? Math.min(content.length, 20 + pick(4)) : pick(content.length);
    // Now and then somebody deletes a sign of the first text.
    const cut = chance(0.2) && content[at] === "x" ? 1 : 0;
    const sign = String.fromCharCode(FIRST_SIGN + typed.size);
    typed.set(sign, file.path);
    this.changeText(file.id, content.slice(0, at) + sign + content.slice(at + cut));
    this.engine.markDirty(this.school.workspaceId, file.id, this.files.find(({ id }) => id === file.id)!.content);
  }

  async createFile(filePath: string): Promise<void> {
    const response = await this.fetch(`${this.school.url}/files`, {
      method: "POST",
      body: JSON.stringify({ path: filePath, content: START_TEXT }),
    }).catch(() => null);
    const { file } = (await response?.json().catch(() => null) ?? {}) as Partial<WorkspaceFileMutationResponse>;
    if (this.isClosed || file === undefined || this.files.some(({ id }) => id === file.id)) {
      return;
    }
    const { workspaceId } = this.school;
    this.engine.registerFile({ workspaceId, fileId: file.id, content: file.content, version: file.version });
    this.files = [...this.files, file];
    this.shareFiles([file]);
  }

  /** Whatever the status says: unsent text must not be called saved, and nothing may be mixed. */
  check(): void {
    const { workspaceId } = this.school;
    const state = readSaveState(this.engine, { id: workspaceId, frozen: false }, "saved");
    const unsent = this.files.filter(({ content }) =>
      signsIn(content).some((sign) => !this.school.received.has(sign)),
    );
    if (state === "saved" && unsent.length > 0) {
      this.world.violations.push(`saved, but not received: ${unsent.map(({ path: name }) => name)}`);
    }
    for (const { id, path: name, content } of this.files) {
      const saved = this.engine.getFileState(workspaceId, id);
      if (saved !== undefined && saved.content !== content) {
        this.world.violations.push(`another text is shown than saved: ${name}`);
      }
    }
  }

  async settle(): Promise<void> {
    this.setConnected(true);
    await this.joining;
    await this.join();
    await this.engine.flushAll(this.school.workspaceId);
    await this.refresh();
    // The session has to get there by itself.
    await expect.poll(() => this.isSaved, { timeout: 10_000, interval: 5 }).toBe(true);
    await this.delivery;
    await this.refreshing;
  }

  get texts(): Readonly<Record<string, string>> {
    return Object.fromEntries(this.files.map((file) => [file.path, file.content]));
  }

  get isSaved(): boolean {
    return this.shared?.state === "synced" && !this.engine.hasPendingOrFailedChanges();
  }
}

let school: School;
afterEach(async () => {
  await school.close();
});

/**
 * `hasRestarts`: the server forgets now and then which updates it has received. Then nobody can
 * tell for sure whether text of two people at the same place is the same, so that it may appear
 * twice; still nothing gets lost.
 */
async function editTogether(
  seed: number,
  happened: Map<string, number>,
  hasRestarts: boolean,
): Promise<void> {
  const random = createRandom(seed);
  const world: World = {
    random,
    chance: (probability) => random() < probability,
    pick: (max) => Math.floor(random() * (max + 1)),
    typed: new Map(),
    violations: [],
    happened,
    isNetworkBad: false,
  };
  const { chance, pick } = world;
  const count = (event: string) => happened.set(event, (happened.get(event) ?? 0) + 1);
  school = new School();
  const child = await school.signIn("ada", "student");
  const teacher = await school.signIn("hopper", "teacher");
  school.createWorkspace(child.id, teacher.id, ["a.py", "b.py", "c.py"]);

  const pages: Page[] = [];
  school.onEvent((event) => pages.forEach((page) => page.receive(event)));
  const openPage = async (user: User, journal: MemoryOnlyDirtyJournal): Promise<Page> => {
    const page = new Page(school, world, user, journal);
    await page.open();
    pages.push(page);
    return page;
  };
  // Each device has a journal of its own.
  const journals = new Map<Page, MemoryOnlyDirtyJournal>();
  const openOn = async (user: User, journal = new MemoryOnlyDirtyJournal()) =>
    void journals.set(await openPage(user, journal), journal);

  await openOn(teacher);
  await pages[0]!.join();
  // The child begins alone on two devices; the first conflict or save brings it to the teacher.
  await openOn(child);
  await openOn(child);

  const snapshot = (await (
    await child.fetch(`${school.url}/snapshots`, {
      method: "POST",
      body: JSON.stringify({ kind: "named", message: "Anfang" }),
    })
  ).json()) as { id: string };

  /** Signs that were on the server when somebody removed the text they stand in. */
  const removed = new Set<string>();
  const restore = async () => {
    let response: Response;
    do {
      // Refused if somebody has saved a file alone in the meantime.
      response = await child.fetch(`${school.url}/snapshots/${snapshot.id}/restore`, { method: "POST" });
    } while (response.status === 409);
    if (response.status === 400) {
      return; // All files of the snapshot are locked by now.
    }
    const { safetySnapshotId } = (await response.json()) as { safetySnapshotId: string };
    const safety = await child.fetch(`${school.url}/snapshots/${safetySnapshotId}`);
    const { files } = (await safety.json()) as { files: { content: string }[] };
    files.forEach(({ content }) => signsIn(content).forEach((sign) => removed.add(sign)));
    count("restore");
  };
  const ownFiles = () =>
    school.files.filter((file) => !file.isLocked && !file.path.includes("eigene-fassung"));

  world.isNetworkBad = true;
  const steps = 120;
  let restoring: Promise<void> | undefined;
  for (let step = 0; step < steps; step += 1) {
    const page = pages[pick(pages.length - 1)]!;
    page.type();
    if (chance(0.05)) {
      page.setConnected(false);
    }
    if (chance(0.2)) {
      pages[pick(pages.length - 1)]!.setConnected(true);
    }
    if (chance(0.03)) {
      // The session ends for one of them, as after another tab was closed.
      await child.fetch(`${school.url}/collab/leave`, { method: "POST" });
    }
    if (hasRestarts && chance(0.04)) {
      (school.backend.collabAuthority as unknown as { sessions: Map<number, unknown> }).sessions.clear();
      count("restart");
    }
    // Otherwise the teacher stays, so that the session lives on.
    if (chance(0.03) && (page.user === child || hasRestarts)) {
      page.leave();
    }
    if (chance(0.02) && !page.isTogether) {
      void page.join();
    }
    if (chance(0.02) && page.user === child) {
      page.close();
      pages.splice(pages.indexOf(page), 1);
      count("closed page");
      const journal = journals.get(page)!;
      // The last key before the page is closed can come too late even for the storage.
      const entries = await journal.listAll();
      const stored = new Set(entries.flatMap(({ content }) => signsIn(content)));
      page.signs.forEach((sign) => {
        if (!stored.has(sign) && !school.received.has(sign)) {
          count("key too late for the storage");
          removed.add(sign);
        }
      });
      // Known limit: nobody asks for unsent text whose file was deleted before the page is opened.
      const ids = school.files.map(({ id }) => id);
      for (const { content } of entries.filter(({ fileId }) => !ids.includes(fileId))) {
        signsIn(content).forEach((sign) => removed.add(sign));
      }
      await openOn(child, journal);
    }
    if (chance(0.02)) {
      void page.createFile(`neu${step}.py`);
    }
    const files = ownFiles();
    if (chance(0.025) && files.length > 1) {
      const how = chance(0.5) ? "lock" : "deletion";
      school.replaceFile(files[pick(files.length - 1)]!.id, how).forEach((sign) => removed.add(sign));
      count(how);
    }
    if (step === steps / 2) {
      restoring = restore();
    }
    pages.forEach((other) => other.check());
    await pause(random() * 5);
  }
  await restoring;

  world.isNetworkBad = false;
  for (let round = 0; round < 5; round += 1) {
    for (const page of pages) {
      await page.settle();
      page.check();
    }
  }

  const { files } = school;
  for (const page of pages) {
    expect(page.texts).toEqual(Object.fromEntries(files.map((file) => [file.path, file.text])));
    expect(page.isSaved).toBe(true);
  }
  expect(world.violations).toEqual([]);
  // A rescued copy contains the whole text of its file, also what others have typed there.
  const copies = files.filter((file) => file.path.includes("eigene-fassung"));
  const originals = files.filter((file) => !copies.includes(file));
  const wrong = [...world.typed].flatMap(([sign, filePath]) => {
    const countIn = (text: string) => text.split(sign).length - 1;
    const isLost = !removed.has(sign) && files.every((file) => countIn(file.text) === 0);
    const isMixed = files.some((file) => countIn(file.text) > 0 && !file.path.startsWith(filePath));
    const isDoubled =
      files.some((file) => countIn(file.text) > 1) ||
      // Whatever has reached the server before is part of both.
      (!removed.has(sign) &&
        [originals, copies].every((list) => list.some((file) => countIn(file.text) > 0)));
    return isLost || isMixed || (isDoubled && !hasRestarts)
      ? [`${sign.charCodeAt(0) - FIRST_SIGN} in ${filePath}: ${JSON.stringify({ isLost, isMixed, isDoubled })}`]
      : [];
  });
  expect(wrong).toEqual([]);
  // The first text is not doubled either.
  for (const { path: name, text } of hasRestarts ? [] : originals) {
    const untyped = [...text].filter((sign) => sign.charCodeAt(0) < FIRST_SIGN).length;
    expect(untyped, name).toBeLessThanOrEqual(START_TEXT.length);
  }
}

describe("editing the same files together", () => {
  const happened = new Map<string, number>();
  const seeds = (count: number) => Array.from({ length: count }, (_, i) => i + 1);

  it.each(seeds(16))(
    "keeps every typed sign exactly once and ends with equal texts (seed %i)",
    (seed) => editTogether(seed, happened, false),
    30_000,
  );

  it.each(seeds(6))(
    "loses nothing if the server restarts in between (seed %i)",
    (seed) => editTogether(seed, happened, true),
    30_000,
  );

  it("has tried everything that can go wrong", () => {
    for (const event of [
      "closed page",
      "conflict",
      "deletion",
      "failed join",
      "leave",
      "lock",
      "lost answer",
      "lost request",
      "reconnect",
      "rescued copy",
      "restart",
      "restore",
      "session",
      "text from the journal",
    ]) {
      expect(happened.get(event), event).toBeGreaterThanOrEqual(5);
    }
  });
});
