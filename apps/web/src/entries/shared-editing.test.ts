import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AuthClient,
  KeepaliveBudgetScheduler,
  MemoryOnlyDirtyJournal,
  SaveEngine,
} from "@oide/client-core";
import { OIDE_API_PREFIX, type RealtimeEvent, type WorkspaceDetail } from "@oide/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { createApp, type BackendApp } from "../../../backend/dist/app.js";
import { loadConfigFromEnv } from "../../../backend/dist/config.js";
import { SharedFileSet, type ApiFetchLike } from "./shared-file-set.js";

/**
 * Several people edit one file on the real server through a bad network. Everybody types signs
 * that nobody else types, so a lost or doubled one is easy to find.
 */

const START_TEXT = Array.from({ length: 12 }, (_, i) => `zeile ${i} xxxxxxxx`).join("\n");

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

class School {
  readonly backend: BackendApp;
  private readonly dir = mkdtempSync(path.join(os.tmpdir(), "oide-shared-editing-"));
  workspaceId = "";
  fileId = "";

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

  /** Returns a function that sends requests as this user, without any network problems. */
  async signIn(username: string, role: "student" | "teacher"): Promise<{ id: number; fetch: ApiFetchLike }> {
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
        return new Response(response.body, { status: response.statusCode });
      },
    };
  }

  createWorkspace(ownerId: number, teacherIds: readonly number[], content: string): void {
    this.backend.dbManager.writeTx((db) => {
      const courseId = db
        .prepare("INSERT INTO courses (school_id, slug, title, school_year) VALUES (1, '2026-27/if', 'Q1', '2026/27')")
        .run().lastInsertRowid;
      const join = db.prepare("INSERT INTO course_memberships (course_id, user_id, role) VALUES (?, ?, ?)");
      join.run(courseId, ownerId, "student");
      teacherIds.forEach((id) => join.run(courseId, id, "teacher"));
      const workspaceId = db
        .prepare("INSERT INTO workspaces (owner_id, course_id, kind, name) VALUES (?, ?, 'python', 'Test')")
        .run(ownerId, courseId).lastInsertRowid;
      const fileId = db
        .prepare(
          `INSERT INTO workspace_files (workspace_id, path, name, mime_type, content_text, content_sha256, size_bytes)
           VALUES (?, 'main.py', 'main.py', 'text/plain', ?, ?, ?)`,
        )
        .run(workspaceId, content, "a".repeat(64), Buffer.byteLength(content)).lastInsertRowid;
      this.workspaceId = String(workspaceId);
      this.fileId = String(fileId);
    }, "test:seed");
  }

  get url(): string {
    return `${OIDE_API_PREFIX}/workspaces/${this.workspaceId}`;
  }

  get savedText(): string {
    return this.backend.dbManager.read(
      (db) => db.prepare("SELECT content_text AS text FROM workspace_files WHERE id = ?").get(Number(this.fileId)) as { text: string },
    ).text;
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
  }
}

interface Typist {
  readonly type: () => void;
  readonly text: () => string;
  readonly settle: () => Promise<void>;
}

let school: School;
afterEach(async () => {
  await school.close();
});

describe("editing one file together", () => {
  it.each(Array.from({ length: 12 }, (_, i) => i + 1))(
    "keeps every typed sign exactly once and ends with equal texts (seed %i)",
    async (seed) => {
      const random = createRandom(seed);
      const chance = (probability: number) => random() < probability;
      const pick = (length: number) => Math.floor(random() * (length + 1));
      school = new School();
      const owner = await school.signIn("ada", "student");
      const teachers = [
        await school.signIn("hopper", "teacher"),
        await school.signIn("turing", "teacher"),
      ].slice(0, 1 + (seed % 2));
      school.createWorkspace(owner.id, teachers.map(({ id }) => id), START_TEXT);

      let isNetworkBad = true;
      const typed: string[] = [];
      let nextSign = 0xe000;
      const newSign = (): string => {
        const sign = String.fromCharCode(nextSign++);
        typed.push(sign);
        return sign;
      };

      /** Requests are late or never arrive; `losesAnswers` also drops answers of the server. */
      const throughNetwork =
        (send: ApiFetchLike, losesAnswers: boolean): ApiFetchLike =>
        async (url, init) => {
          if (!isNetworkBad) {
            return send(url, init);
          }
          await pause(random() * 12);
          if (chance(0.12)) {
            throw new TypeError("Failed to fetch");
          }
          const response = await send(url, init);
          await pause(random() * 12);
          if (losesAnswers && chance(0.12)) {
            throw new TypeError("Failed to fetch");
          }
          return response;
        };

      const getWorkspace = async (send: ApiFetchLike) =>
        (await (await send(school.url)).json()) as WorkspaceDetail;

      const listeners = new Set<(event: RealtimeEvent) => void>();
      school.onEvent((event) => listeners.forEach((listener) => listener(event)));

      const join = async (
        user: { fetch: ApiFetchLike },
        held?: { savedContent: string; content: string; version: number },
      ) => {
        const enter = async () =>
          (await user.fetch(`${school.url}/collab/join`, { method: "POST", body: "{}" })).ok;
        const files = new SharedFileSet({
          workspaceId: school.workspaceId,
          apiFetch: throughNetwork(user.fetch, true),
          rejoin: enter,
          retryDelayMs: 10,
          ...(held !== undefined ? { heldFiles: [{ fileId: school.fileId, ...held }] } : {}),
        });
        let isConnected = true;
        let delivery = Promise.resolve();
        const listener = (event: RealtimeEvent) => {
          if (event.type !== "collab.update" || !isConnected) {
            return;
          }
          // Late, but in order, as in one stream.
          delivery = delivery.then(async () => {
            await pause(isNetworkBad ? random() * 10 : 0);
            files.receive(event);
          });
        };
        expect(await enter()).toBe(true);
        listeners.add(listener);
        files.start((await getWorkspace(user.fetch)).files, null);
        const document = files.getDocument(school.fileId)!;
        return {
          files,
          type: () => {
            const { text } = document;
            const at = pick(text.length);
            // Now and then somebody deletes a sign of the first text.
            const cut = chance(0.2) && text[at] === "x" ? 1 : 0;
            files.setText(school.fileId, text.slice(0, at) + newSign() + text.slice(at + cut));
          },
          text: () => document.text,
          setConnected: (connected: boolean) => {
            if (connected && !isConnected) {
              isConnected = true;
              void files.catchUpAll();
            }
            isConnected = connected;
          },
          settle: async () => {
            isConnected = true;
            await files.flush();
            await files.catchUpAll();
            await files.flush();
            await delivery;
          },
          leave: () => {
            listeners.delete(listener);
            files.close();
          },
        };
      };

      /** A tab that works alone and joins when the server reports a conflict. */
      const openSoloTab = async (user: { fetch: ApiFetchLike }): Promise<Typist> => {
        let shared: Awaited<ReturnType<typeof join>> | null = null;
        let joining: Promise<void> | null = null;
        const engine = new SaveEngine({
          sharedDevice: true,
          authClient: new AuthClient(),
          dirtyJournal: new MemoryOnlyDirtyJournal(),
          keepaliveScheduler: new KeepaliveBudgetScheduler(),
          debounceMs: 5,
          fetch: (url, init) => throughNetwork(user.fetch, false)(String(url), init),
          onConflict: () => {
            joining = (async () => {
              const { savedContent, content, expectedVersion } = engine.getFileState(school.workspaceId, school.fileId)!;
              shared = await join(user, { savedContent, content, version: expectedVersion });
              engine.setSharedFiles(shared.files);
            })();
          },
        });
        const { files } = await getWorkspace(user.fetch);
        let soloText = files[0]!.content;
        engine.registerFile({ workspaceId: school.workspaceId, fileId: school.fileId, content: soloText, version: files[0]!.version });
        return {
          type: () => {
            if (shared !== null) {
              shared.type();
            } else if (joining === null) {
              const at = pick(soloText.length);
              soloText = soloText.slice(0, at) + newSign() + soloText.slice(at);
              engine.markDirty(school.workspaceId, school.fileId, soloText);
            }
          },
          text: () => shared?.text() ?? soloText,
          settle: async () => {
            // Without anything typed the solo tab would simply keep showing an older text.
            await joining;
            if (shared === null) {
              soloText += newSign();
              engine.markDirty(school.workspaceId, school.fileId, soloText);
              await engine.flushAll(school.workspaceId);
              await joining;
            }
            await shared?.settle();
          },
        };
      };

      const snapshot = await owner.fetch(`${school.url}/snapshots`, {
        method: "POST",
        body: JSON.stringify({ kind: "named", message: "Anfang" }),
      });
      expect(snapshot.ok, await snapshot.clone().text()).toBe(true);
      const { id: snapshotId } = (await snapshot.json()) as { id: string };

      const partners = await Promise.all([owner, ...teachers].map((user) => join(user)));
      const everybody: Typist[] = [...partners, await openSoloTab(owner)];

      const removedSigns = new Set<string>();
      const restore = async () => {
        const response = await owner.fetch(`${school.url}/snapshots/${snapshotId}/restore`, { method: "POST" });
        expect(response.status, await response.clone().text()).toBe(200);
        const { safetySnapshotId } = (await response.json()) as { safetySnapshotId: string };
        const safety = await owner.fetch(`${school.url}/snapshots/${safetySnapshotId}`);
        const copy = (await safety.json()) as { files: { content: string }[] };
        [...copy.files[0]!.content].forEach((sign) => removedSigns.add(sign));
      };
      const steps = 90;
      let restoring: Promise<void> | undefined;
      for (let step = 0; step < steps; step += 1) {
        everybody[pick(everybody.length - 1)]!.type();
        if (chance(0.06)) {
          partners[pick(partners.length - 1)]!.setConnected(false);
        }
        if (chance(0.2)) {
          partners[pick(partners.length - 1)]!.setConnected(true);
        }
        if (chance(0.03)) {
          // The session ends for one of them, as after a restart or when another tab is closed.
          await owner.fetch(`${school.url}/collab/leave`, { method: "POST" });
        }
        if (step === steps / 2) {
          restoring = restore();
        }
        await pause(random() * 5);
      }
      await restoring;

      isNetworkBad = false;
      for (let round = 0; round < 3; round += 1) {
        for (const person of everybody) {
          await person.settle();
        }
      }

      const { savedText } = school;
      for (const person of everybody) {
        expect(person.text()).toBe(savedText);
      }
      expect(removedSigns.size).toBeGreaterThan(0);
      const wrong = typed.filter((sign) => {
        const count = savedText.split(sign).length - 1;
        return count !== 1 && !(count === 0 && removedSigns.has(sign));
      });
      expect(wrong.map((sign) => sign.charCodeAt(0) - 0xe000)).toEqual([]);
      // The first text is not doubled either.
      const untyped = [...savedText].filter((sign) => sign < "\ue000").join("");
      expect(untyped.length).toBeLessThanOrEqual(START_TEXT.length);
      partners.forEach((partner) => partner.leave());
    },
    30_000,
  );
});
