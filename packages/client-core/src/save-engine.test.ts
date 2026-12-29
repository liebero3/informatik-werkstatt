import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  FileSaveRequest,
  FileSaveResponse,
  NativeDirtyFileSnapshot,
  NativeSaveAckEvent,
  OideNativeBridgeV1,
} from "@oide/contracts";
import { AuthClient } from "./auth-client.js";
import { MemoryOnlyDirtyJournal } from "./dirty-journal.js";
import { KeepaliveBudgetScheduler } from "./keepalive-scheduler.js";
import { NativeHostAdapter } from "./native-host-adapter.js";
import {
  generateClientSessionUuid,
  PERSONAL_DEVICE_AUTOSAVE_DEBOUNCE_MS,
  SHARED_DEVICE_AUTOSAVE_DEBOUNCE_MS,
  SaveEngine,
  type ExamLateSaveEvent,
  type SaveConflictEvent,
  type SaveEngineOptions,
  type SaveStaleSeqEvent,
  type SaveSuccessEvent,
} from "./save-engine.js";

const SHA = "a".repeat(64);

function jsonResponse(body: FileSaveResponse, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("SaveEngine", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  describe("when the session has ended", () => {
    const principal = {
      userId: "7",
      schoolId: "1",
      username: "lena",
      displayName: "Lena",
      schoolRole: "student",
      authMethod: "oidc",
      sharedDevice: true,
      deviceKind: "web",
      sessionScope: { kind: "full" },
    } as const;
    const newSession = {
      accessToken: "oides_new_token_1234567",
      tokenType: "Bearer",
      expiresAt: "2026-12-29T08:00:00.000Z",
      principal: { ...principal },
    } as const;
    const setup = (refuse: () => Promise<Response>, options: Partial<SaveEngineOptions> = {}) => {
      const authClient = new AuthClient({
        initialAccessToken: "oides_ended_token_123456",
        initialPrincipal: principal,
      });
      const { engine, requests, pageEvents } = setupEngine(
        async (request, init) =>
          new Headers(init.headers).get("Authorization") === `Bearer ${newSession.accessToken}`
            ? savedResponse(request)
            : refuse(),
        { authClient, ...options },
      );
      const leave = () => {
        const event = new Event("beforeunload", { cancelable: true });
        pageEvents.dispatchEvent(event);
        return event.defaultPrevented;
      };
      return { authClient, engine, requests, leave };
    };
    const refuse = async () => new Response(null, { status: 401 });

    it("keeps the text and saves it after signing in again", async () => {
      const { authClient, engine, requests } = setup(refuse);
      engine.markDirty("ws", "f", "typed");
      expect((await engine.flushAll("ws")).ok).toBe(false);
      expect(authClient.getState().sessionEnd).toBe("expired");

      // Until then the server would only refuse everything.
      const sentUntilExpired = requests.length;
      engine.markDirty("ws", "f", "typed on");
      expect((await engine.flushAll("ws")).ok).toBe(false);
      await engine.flushPagehide();
      expect(engine.collectDirtySnapshots()).toEqual([]);
      expect(requests).toHaveLength(sentUntilExpired);

      await authClient.signIn(Promise.resolve(newSession));
      expect((await engine.flushAll("ws")).ok).toBe(true);
      expect(engine.getFileState("ws", "f")).toMatchObject({
        content: "typed on",
        dirty: false,
      });
      engine.dispose();
    });

    it("sends a save again that was still running for the old session", async () => {
      let answer = () => {};
      const answered = new Promise<void>((resolve) => (answer = resolve));
      const { authClient, engine } = setup(() => answered.then(refuse));
      engine.markDirty("ws", "f", "typed");
      const save = engine.flushFile("ws", "f");
      await authClient.signIn(Promise.resolve(newSession));
      answer();
      await save;
      expect(authClient.getState().sessionEnd).toBeNull();
      expect(engine.getFileState("ws", "f")).toMatchObject({ dirty: false, lastFailureKind: null });
      engine.dispose();
    });

    it("never saves under another account, even before the page has changed over", async () => {
      const { authClient, engine, requests } = setup(refuse);
      engine.markDirty("ws", "f", "typed");
      const other = { ...newSession, principal: { ...principal, userId: "8" } };
      await authClient.signIn(Promise.resolve(other), () => true);
      expect((await engine.flushAll("ws")).ok).toBe(false);
      await engine.flushPagehide();
      expect(engine.collectDirtySnapshots()).toEqual([]);
      expect(requests).toEqual([]);
      expect(engine.getFileState("ws", "f")).toMatchObject({ content: "typed", dirty: true });
      engine.dispose();
    });

    it("asks before leaving, also right after more was typed", async () => {
      const { authClient, engine, leave } = setup(refuse);
      expect(leave()).toBe(false);
      engine.markDirty("ws", "f", "typed");
      await engine.flushFile("ws", "f");
      engine.markDirty("ws", "f", "typed on");
      expect(leave()).toBe(true);

      await authClient.signIn(Promise.resolve(newSession));
      await engine.flushAll("ws");
      await authClient.endOwnSession();
      expect(leave()).toBe(false);
      engine.markDirty("ws", "f", "typed after signing out elsewhere");
      expect(leave()).toBe(true);
      engine.dispose();
    });

    it("asks before leaving in the iPad app as well, and sends nothing in vain", async () => {
      const nativeAdapter = { isAvailable: () => true, flushOnPagehide: async () => {} };
      for (const options of [
        {},
        { keepaliveScheduler: new KeepaliveBudgetScheduler({ nativeAdapter }) },
      ]) {
        const { authClient, engine, requests, leave } = setup(refuse, options);
        engine.markDirty("ws", "f", "typed");
        await authClient.send(refuse);
        expect(leave()).toBe(true);
        expect(requests).toEqual([]);
        engine.dispose();
      }
    });
  });

  it("has nothing pending any more when it reports the last save", async () => {
    const pending: boolean[] = [];
    const engine: SaveEngine = new SaveEngine({
      sharedDevice: true,
      authClient: new AuthClient({ initialAccessToken: "oides_save_test_token_1234" }),
      dirtyJournal: new MemoryOnlyDirtyJournal(),
      keepaliveScheduler: new KeepaliveBudgetScheduler({ sendKeepalive: vi.fn() }),
      fetch: async (_url, init) => {
        const { content, expectedVersion } = JSON.parse(String(init?.body)) as FileSaveRequest;
        if (content === "first") {
          engine.markDirty("ws", "1", "typed while saving");
        }
        return jsonResponse({
          outcome: "saved",
          version: expectedVersion + 1,
          contentSha256: SHA,
          showcaseOptOut: false,
        });
      },
      onSaved: () => pending.push(engine.hasPendingOrFailedChanges("ws")),
    });
    engine.registerFile({ workspaceId: "ws", fileId: "1", content: "", version: 1 });
    engine.markDirty("ws", "1", "first");
    await engine.flushFile("ws", "1");
    expect(pending).toEqual([true, false]);
  });

  it("uses 1000 ms debounce on shared devices and 2500 ms on personal devices, coalescing rapid edits with monotonic clientSeq", async () => {
    vi.useFakeTimers();

    const sentRequests: FileSaveRequest[] = [];
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body)) as FileSaveRequest;
      sentRequests.push(req);
      return jsonResponse({
        outcome: "saved",
        version: req.expectedVersion + 1,
        contentSha256: SHA,
        showcaseOptOut: false,
      });
    });

    const authClient = new AuthClient({
      initialAccessToken: "oides_save_test_token_1234",
      fetch: fetchMock,
    });
    const journal = new MemoryOnlyDirtyJournal();
    const scheduler = new KeepaliveBudgetScheduler({ sendKeepalive: vi.fn() });

    const sharedEngine = new SaveEngine({
      sharedDevice: true,
      authClient,
      dirtyJournal: journal,
      keepaliveScheduler: scheduler,
      fetch: fetchMock,
      clientSessionId: "tab_session_1",
    });
    expect(sharedEngine.debounceMs).toBe(SHARED_DEVICE_AUTOSAVE_DEBOUNCE_MS);

    const personalEngine = new SaveEngine({
      sharedDevice: false,
      authClient,
      dirtyJournal: journal,
      keepaliveScheduler: scheduler,
      fetch: fetchMock,
    });
    expect(personalEngine.debounceMs).toBe(PERSONAL_DEVICE_AUTOSAVE_DEBOUNCE_MS);
    personalEngine.dispose();

    sharedEngine.registerFile({
      workspaceId: "ws_1",
      fileId: "f_1",
      content: "v0",
      version: 1,
    });

    // Rapid edits within 1000 ms coalesce into a single PUT with latest clientSeq = 3.
    sharedEngine.markDirty("ws_1", "f_1", "v1");
    await vi.advanceTimersByTimeAsync(300);
    sharedEngine.markDirty("ws_1", "f_1", "v2");
    await vi.advanceTimersByTimeAsync(300);
    sharedEngine.markDirty("ws_1", "f_1", "v3");

    expect(sentRequests).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1_000);

    expect(sentRequests).toHaveLength(1);
    expect(sentRequests[0]).toEqual({
      content: "v3",
      expectedVersion: 1,
      clientSessionId: "tab_session_1",
      clientSeq: 3,
      isKeepalive: false,
    });

    const state = sharedEngine.getFileState("ws_1", "f_1");
    expect(state?.expectedVersion).toBe(2);
    expect(state?.dirty).toBe(false);
    expect(await journal.get("ws_1", "f_1")).toBeUndefined();

    sharedEngine.dispose();
  });

  it("handles all 4 success OCC outcomes (saved, idempotent_replay, semantic_noop, continued) cleanly with zero self-conflicts", async () => {
    const outcomes = [
      "saved",
      "idempotent_replay",
      "semantic_noop",
      "continued",
    ] as const;

    let version = 1;
    let idx = 0;
    const fetchMock = vi.fn(async () => {
      const outcome = outcomes[idx] ?? "saved";
      idx += 1;
      if (outcome === "saved" || outcome === "continued") {
        version += 1;
      }
      return jsonResponse({
        outcome,
        version,
        contentSha256: SHA,
        showcaseOptOut: false,
      });
    });

    const savedEvents: SaveSuccessEvent[] = [];
    const conflictSpy = vi.fn();

    const engine = new SaveEngine({
      sharedDevice: true,
      authClient: new AuthClient({ initialAccessToken: "oides_tok_1234567890" }),
      dirtyJournal: new MemoryOnlyDirtyJournal(),
      keepaliveScheduler: new KeepaliveBudgetScheduler({ sendKeepalive: vi.fn() }),
      fetch: fetchMock,
      onSaved: (ev) => savedEvents.push(ev),
      onConflict: conflictSpy,
    });

    engine.registerFile({ workspaceId: "ws_1", fileId: "f_1", content: "init", version: 1 });

    for (let i = 0; i < outcomes.length; i += 1) {
      engine.markDirty("ws_1", "f_1", `edit_${i}`);
      await engine.flushFile("ws_1", "f_1");
    }

    expect(savedEvents.map((e) => e.outcome)).toEqual([...outcomes]);
    expect(conflictSpy).not.toHaveBeenCalled();
    expect(engine.getFileState("ws_1", "f_1")?.expectedVersion).toBe(3);
    expect(engine.getFileState("ws_1", "f_1")?.dirty).toBe(false);

    engine.dispose();
  });

  it("handles stale_client_seq by re-syncing with a newer monotonic clientSeq without false conflict UI", async () => {
    const sentSeqs: number[] = [];
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(async (_url: string | URL | Request, init?: RequestInit) => {
        const req = JSON.parse(String(init?.body)) as FileSaveRequest;
        sentSeqs.push(req.clientSeq);
        return jsonResponse(
          {
            outcome: "stale_client_seq",
            version: 5,
            contentSha256: SHA,
            showcaseOptOut: false,
          },
          409,
        );
      })
      .mockImplementationOnce(async (_url: string | URL | Request, init?: RequestInit) => {
        const req = JSON.parse(String(init?.body)) as FileSaveRequest;
        sentSeqs.push(req.clientSeq);
        return jsonResponse({
          outcome: "continued",
          version: 6,
          contentSha256: SHA,
          showcaseOptOut: false,
        });
      });

    const staleEvents: SaveStaleSeqEvent[] = [];
    const conflictSpy = vi.fn();

    const engine = new SaveEngine({
      sharedDevice: true,
      authClient: new AuthClient({ initialAccessToken: "oides_tok_1234567890" }),
      dirtyJournal: new MemoryOnlyDirtyJournal(),
      keepaliveScheduler: new KeepaliveBudgetScheduler({ sendKeepalive: vi.fn() }),
      fetch: fetchMock,
      onStaleSeq: (ev) => staleEvents.push(ev),
      onConflict: conflictSpy,
    });

    engine.registerFile({ workspaceId: "ws_1", fileId: "f_1", content: "a", version: 4 });
    engine.markDirty("ws_1", "f_1", "updated");
    await engine.flushFile("ws_1", "f_1");

    expect(staleEvents).toHaveLength(1);
    expect(conflictSpy).not.toHaveBeenCalled();
    expect(sentSeqs).toEqual([1, 2]);
    expect(engine.getFileState("ws_1", "f_1")?.expectedVersion).toBe(6);
    expect(engine.getFileState("ws_1", "f_1")?.dirty).toBe(false);

    engine.dispose();
  });

  it("handles conflict (HTTP 409) by preserving local draft and emitting serverContent + backup artifact ID for 3-way merge", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse(
        {
          outcome: "conflict",
          version: 9,
          serverVersion: 9,
          serverContent: "// edited on iPad",
          conflictBackupArtifactId: "art_backup_77",
          contentSha256: SHA,
          showcaseOptOut: false,
        },
        409,
      ),
    );

    const conflicts: SaveConflictEvent[] = [];
    const engine = new SaveEngine({
      sharedDevice: false,
      authClient: new AuthClient({ initialAccessToken: "oides_tok_1234567890" }),
      dirtyJournal: new MemoryOnlyDirtyJournal(),
      keepaliveScheduler: new KeepaliveBudgetScheduler({ sendKeepalive: vi.fn() }),
      fetch: fetchMock,
      onConflict: (ev) => conflicts.push(ev),
    });

    engine.registerFile({ workspaceId: "ws_1", fileId: "f_1", content: "base", version: 7 });
    engine.markDirty("ws_1", "f_1", "// edited on PC");
    await engine.flushFile("ws_1", "f_1");

    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toEqual({
      workspaceId: "ws_1",
      fileId: "f_1",
      localContent: "// edited on PC",
      serverContent: "// edited on iPad",
      serverVersion: 9,
      conflictBackupArtifactId: "art_backup_77",
      collabActive: false,
    });

    // Local draft MUST NOT be lost!
    expect(engine.getFileState("ws_1", "f_1")?.content).toBe("// edited on PC");
    expect(engine.getFileState("ws_1", "f_1")?.dirty).toBe(true);

    engine.dispose();
  });

  it("handles exam_late_save without losing local text", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse(
        {
          outcome: "exam_late_save",
          version: 12,
          contentSha256: SHA,
          showcaseOptOut: false,
        },
        200,
      ),
    );

    const lateEvents: ExamLateSaveEvent[] = [];
    const engine = new SaveEngine({
      sharedDevice: true,
      authClient: new AuthClient({ initialAccessToken: "oides_tok_1234567890" }),
      dirtyJournal: new MemoryOnlyDirtyJournal(),
      keepaliveScheduler: new KeepaliveBudgetScheduler({ sendKeepalive: vi.fn() }),
      fetch: fetchMock,
      onExamLateSave: (ev) => lateEvents.push(ev),
    });

    engine.registerFile({
      workspaceId: "ws_exam",
      fileId: "f_exam",
      content: "answer",
      version: 12,
      priority: "exam_code",
    });
    engine.markDirty("ws_exam", "f_exam", "final exam answer");
    await engine.flushFile("ws_exam", "f_exam");

    expect(lateEvents).toHaveLength(1);
    expect(lateEvents[0]?.localContent).toBe("final exam answer");
    expect(engine.getFileState("ws_exam", "f_exam")?.content).toBe("final exam answer");

    engine.dispose();
  });

  it("wires NativeHostAdapter dirty collector and native save acknowledgements cleanly", async () => {
    const bridgeHooks: {
      collector: (() => readonly NativeDirtyFileSnapshot[]) | null;
      ackHandler: ((ack: NativeSaveAckEvent) => void) | null;
    } = {
      collector: null,
      ackHandler: null,
    };

    const fakeBridge: OideNativeBridgeV1 = {
      protocolVersion: 1,
      getEnvironment: vi.fn(),
      getDiagnostics: vi.fn(),
      loginKeycloak: vi.fn(),
      scanQrLogin: vi.fn(),
      wipeSharedDevice: vi.fn(),
      setEditorContext: vi.fn(),
      onCommand: vi.fn(() => () => {}),
      onInsertText: vi.fn(() => () => {}),
      registerDirtyCollector: vi.fn((fn) => {
        bridgeHooks.collector = fn;
      }),
      onNativeSaveAck: vi.fn((fn) => {
        bridgeHooks.ackHandler = fn;
        return () => {
          bridgeHooks.ackHandler = null;
        };
      }),
      flushPendingOfflineSaves: vi.fn(async () => ({ flushedCount: 1, remainingCount: 0 })),
      startExamFromTicket: vi.fn(),
      switchExamPart: vi.fn(),
      submitExamAndUnlock: vi.fn(),
      claimHotSwapViaQr: vi.fn(),
      onExamEvent: vi.fn(() => () => {}),
    };

    const adapter = new NativeHostAdapter({ oideNative: fakeBridge });
    expect(adapter.isAvailable()).toBe(true);

    const journal = new MemoryOnlyDirtyJournal();
    const engine = new SaveEngine({
      sharedDevice: true,
      authClient: new AuthClient({ initialAccessToken: "oides_tok_1234567890" }),
      dirtyJournal: journal,
      keepaliveScheduler: new KeepaliveBudgetScheduler({ nativeAdapter: adapter }),
      fetch: vi.fn(),
      clientSessionId: "ipad_tab_1",
    });

    const unbind = adapter.bindSaveEngine(engine);

    engine.registerFile({ workspaceId: "ws_ipad", fileId: "f_1", content: "v1", version: 2 });
    engine.markDirty("ws_ipad", "f_1", "v2 from ipad");

    const snapshots = bridgeHooks.collector?.() ?? [];
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]).toEqual({
      workspaceId: "ws_ipad",
      fileId: "f_1",
      content: "v2 from ipad",
      expectedVersion: 2,
      clientSessionId: "ipad_tab_1",
      clientSeq: 1,
    });

    bridgeHooks.ackHandler?.({
      workspaceId: "ws_ipad",
      fileId: "f_1",
      outcome: "saved",
      version: 3,
      savedAt: "2026-12-12T10:00:00Z",
    });
    // Allow async journal delete microtask to complete.
    await Promise.resolve();

    expect(engine.getFileState("ws_ipad", "f_1")?.expectedVersion).toBe(3);
    expect(engine.getFileState("ws_ipad", "f_1")?.dirty).toBe(false);

    unbind();
    engine.dispose();
  });

  it("does NOT clear dirty state on applyNativeSaveAck if a newer edit arrived after collectDirtySnapshots()", async () => {
    const journal = new MemoryOnlyDirtyJournal();
    const engine = new SaveEngine({
      sharedDevice: true,
      authClient: new AuthClient({ initialAccessToken: "oides_tok_1234567890" }),
      dirtyJournal: journal,
      keepaliveScheduler: new KeepaliveBudgetScheduler({ sendKeepalive: vi.fn() }),
      fetch: vi.fn(),
      clientSessionId: "ipad_tab_race",
    });

    engine.registerFile({ workspaceId: "ws_race", fileId: "f_1", content: "v1", version: 1 });
    engine.markDirty("ws_race", "f_1", "v2_snapshot");

    // Native host snapshots seq 1.
    const snaps = engine.collectDirtySnapshots();
    expect(snaps[0]?.clientSeq).toBe(1);

    // User types a newer edit (seq 2) BEFORE native ack for seq 1 arrives!
    engine.markDirty("ws_race", "f_1", "v3_newer_edit");

    await engine.applyNativeSaveAck({
      workspaceId: "ws_race",
      fileId: "f_1",
      outcome: "saved",
      version: 2,
      savedAt: "2026-12-12T10:00:00Z",
    });

    // Version advances, but newer edit MUST remain dirty and in the journal!
    expect(engine.getFileState("ws_race", "f_1")?.expectedVersion).toBe(2);
    expect(engine.getFileState("ws_race", "f_1")?.dirty).toBe(true);
    expect(engine.getFileState("ws_race", "f_1")?.content).toBe("v3_newer_edit");
    expect((await journal.get("ws_race", "f_1"))?.content).toBe("v3_newer_edit");

    engine.dispose();
  });

  it("handles non-JSON / invalid FileSaveResponse payloads gracefully via onError without unhandled rejections", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("<html>502 Bad Gateway</html>", { status: 200 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ outcome: "not_a_real_outcome" }), { status: 200 }),
      );

    const errors: unknown[] = [];
    const engine = new SaveEngine({
      sharedDevice: true,
      authClient: new AuthClient({ initialAccessToken: "oides_tok_1234567890" }),
      dirtyJournal: new MemoryOnlyDirtyJournal(),
      keepaliveScheduler: new KeepaliveBudgetScheduler({ sendKeepalive: vi.fn() }),
      fetch: fetchMock,
      onError: (ev) => errors.push(ev.error),
    });

    engine.registerFile({ workspaceId: "ws_err", fileId: "f_1", content: "a", version: 1 });
    engine.markDirty("ws_err", "f_1", "b");

    await expect(engine.flushFile("ws_err", "f_1")).resolves.toBeNull();
    await expect(engine.flushFile("ws_err", "f_1")).resolves.toBeNull();

    expect(errors).toHaveLength(2);
    expect(engine.getFileState("ws_err", "f_1")?.dirty).toBe(true);

    engine.dispose();
  });

  it("tells the caller which HTTP status refused a save", async () => {
    const statuses: (number | undefined)[] = [];
    const engine = new SaveEngine({
      sharedDevice: true,
      authClient: new AuthClient({ initialAccessToken: "oides_tok_1234567890" }),
      dirtyJournal: new MemoryOnlyDirtyJournal(),
      keepaliveScheduler: new KeepaliveBudgetScheduler({ sendKeepalive: vi.fn() }),
      fetch: vi
        .fn()
        .mockResolvedValueOnce(new Response("{}", { status: 403 }))
        .mockRejectedValueOnce(new Error("offline")),
      onError: (ev) => statuses.push(ev.httpStatus),
    });
    engine.registerFile({ workspaceId: "ws", fileId: "f", content: "a", version: 1 });
    engine.markDirty("ws", "f", "b");
    await engine.flushFile("ws", "f");
    await engine.flushFile("ws", "f");
    expect(statuses).toEqual([403, undefined]);
    engine.dispose();
  });
});

type PutHandler = (request: FileSaveRequest, init: RequestInit) => Promise<Response>;

/** Engine with one or more registered files, a scripted server and captured page events. */
function setupEngine(handler: PutHandler, options: Partial<SaveEngineOptions> = {}) {
  const requests: FileSaveRequest[] = [];
  const keepaliveIds: string[] = [];
  const pageEvents = new EventTarget();
  const engine = new SaveEngine({
    sharedDevice: true,
    authClient: new AuthClient({ initialAccessToken: "oides_tok_1234567890" }),
    dirtyJournal: new MemoryOnlyDirtyJournal(),
    keepaliveScheduler: new KeepaliveBudgetScheduler({
      sendKeepalive: (item) => {
        keepaliveIds.push(item.id);
      },
    }),
    fetch: async (_url, init) => {
      const request = JSON.parse(String(init?.body)) as FileSaveRequest;
      requests.push(request);
      return handler(request, init ?? {});
    },
    pageEvents,
    random: () => 0,
    ...options,
  });
  engine.registerFile({ workspaceId: "ws", fileId: "f", content: "v0", version: 1 });
  return { engine, requests, keepaliveIds, pageEvents };
}

function savedResponse(request: FileSaveRequest): Response {
  return jsonResponse({
    outcome: "saved",
    version: request.expectedVersion + 1,
    contentSha256: SHA,
    showcaseOptOut: false,
  });
}

/** Never answers on its own, but honours the abort signal like a real fetch. */
function hangUntilAborted(init: RequestInit): Promise<Response> {
  return new Promise((_resolve, reject) => {
    const signal = init.signal;
    signal?.addEventListener("abort", () => reject(signal.reason));
  });
}

describe("SaveEngine recovery", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("has nothing pending any more when onSaved reports the last save", async () => {
    const pending: boolean[] = [];
    const { engine } = setupEngine(async (request) => savedResponse(request), {
      onSaved: () => pending.push(engine.hasPendingOrFailedChanges("ws")),
    });
    engine.registerFile({ workspaceId: "ws", fileId: "g", content: "v0", version: 1 });

    engine.markDirty("ws", "f", "v1");
    engine.markDirty("ws", "g", "v1");
    await engine.flushFile("ws", "f");
    await engine.flushFile("ws", "g");

    expect(pending).toEqual([true, false]);
    engine.dispose();
  });

  it("still reports pending changes in onSaved while newer text waits to be sent", async () => {
    const pending: boolean[] = [];
    const { engine, requests } = setupEngine(
      async (request) => {
        if (request.content === "v1") {
          engine.markDirty("ws", "f", "v2");
        }
        return savedResponse(request);
      },
      { onSaved: () => pending.push(engine.hasPendingOrFailedChanges("ws")) },
    );

    engine.markDirty("ws", "f", "v1");
    await engine.flushFile("ws", "f");

    expect(requests.map((r) => r.content)).toEqual(["v1", "v2"]);
    expect(pending).toEqual([true, false]);
    engine.dispose();
  });

  it("is settled after a flush that was requested while the same text was already being sent", async () => {
    const { engine, requests } = setupEngine(async (request) => savedResponse(request));

    engine.markDirty("ws", "f", "v1");
    const autosave = engine.flushFile("ws", "f");
    const beforeGrading = await engine.flushAll("ws");
    await autosave;

    expect(beforeGrading.ok).toBe(true);
    expect(engine.hasPendingOrFailedChanges("ws")).toBe(false);
    expect(requests).toHaveLength(1);
    engine.dispose();
  });

  it("retries with a growing delay after network errors and 5xx until the text is saved", async () => {
    let attempt = 0;
    const onSaved = vi.fn();
    const { engine, requests } = setupEngine(
      async (request) => {
        attempt += 1;
        if (attempt === 1) {
          throw new TypeError("Failed to fetch");
        }
        return attempt <= 6 ? new Response("", { status: 503 }) : savedResponse(request);
      },
      { random: () => 1, onSaved },
    );

    engine.markDirty("ws", "f", "v1");
    await engine.flushFile("ws", "f");

    for (const [index, delayMs] of [4_000, 8_000, 16_000, 30_000, 30_000, 30_000].entries()) {
      await vi.advanceTimersByTimeAsync(delayMs - 1);
      expect(requests).toHaveLength(index + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(requests).toHaveLength(index + 2);
    }
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(engine.hasPendingOrFailedChanges("ws")).toBe(false);

    await vi.advanceTimersByTimeAsync(120_000);
    expect(requests).toHaveLength(7);
    engine.dispose();
  });

  it("spreads retries between 2 s and the current upper limit", async () => {
    const { engine, requests } = setupEngine(async () => new Response("", { status: 429 }));
    engine.markDirty("ws", "f", "v1");
    await engine.flushFile("ws", "f");
    await vi.advanceTimersByTimeAsync(1_999);
    expect(requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(requests).toHaveLength(2);
    engine.dispose();
  });

  it.each([401, 403, 404, 413, 423])("does not repeat a save refused with HTTP %i", async (status) => {
    const { engine, requests, pageEvents } = setupEngine(
      async () => new Response(JSON.stringify({ code: "refused" }), { status }),
    );
    engine.markDirty("ws", "f", "v1");
    await engine.flushFile("ws", "f");
    pageEvents.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(requests).toHaveLength(1);
    expect(engine.getFileState("ws", "f")?.lastFailureKind).toBe("error");
    engine.dispose();
  });

  it.each([409, 423])("does not repeat a save refused with HTTP %i and no JSON", async (status) => {
    const { engine, requests } = setupEngine(async () => new Response("", { status }));
    engine.markDirty("ws", "f", "v1");
    await engine.flushFile("ws", "f");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(requests).toHaveLength(1);
    expect(engine.getFileState("ws", "f")?.lastFailureKind).toBe("error");
    engine.dispose();
  });

  it.each(["conflict", "exam_late_save"] as const)("does not repeat a save after %s", async (outcome) => {
    const { engine, requests, pageEvents } = setupEngine(async () =>
      jsonResponse({ outcome, version: 9, contentSha256: SHA, showcaseOptOut: false }, 409),
    );
    engine.markDirty("ws", "f", "v1");
    await engine.flushFile("ws", "f");
    pageEvents.dispatchEvent(new Event("online"));
    expect((await engine.flushAll("ws")).ok).toBe(false);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(requests).toHaveLength(1);
    engine.dispose();
  });

  it("keeps late exam text in the journal only until the server has it", async () => {
    let isOnline = false;
    const journal = new MemoryOnlyDirtyJournal();
    const { engine } = setupEngine(
      async () => {
        if (!isOnline) {
          throw new TypeError("Failed to fetch");
        }
        return jsonResponse(
          { outcome: "exam_late_save", version: 9, contentSha256: SHA, showcaseOptOut: false },
          423,
        );
      },
      { dirtyJournal: journal },
    );
    engine.markDirty("ws", "f", "late");
    await engine.flushFile("ws", "f");
    expect(await journal.listAll()).toHaveLength(1);
    isOnline = true;
    await engine.flushFile("ws", "f");
    expect(await journal.listAll()).toEqual([]);
    expect(engine.getFileState("ws", "f")).toMatchObject({ content: "late", dirty: true });
    engine.dispose();
  });

  it("saves at once when the connection is back, and starts again with short delays", async () => {
    let online = false;
    const { engine, requests, pageEvents } = setupEngine(
      async (request) => {
        if (!online) {
          throw new TypeError("Failed to fetch");
        }
        return savedResponse(request);
      },
      { random: () => 1 },
    );
    engine.markDirty("ws", "f", "v1");
    await engine.flushFile("ws", "f");
    await vi.advanceTimersByTimeAsync(4_000 + 8_000);
    expect(requests).toHaveLength(3);

    pageEvents.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(0);
    expect(requests).toHaveLength(4);

    online = true;
    await vi.advanceTimersByTimeAsync(4_000);
    expect(requests).toHaveLength(5);
    expect(engine.hasPendingOrFailedChanges("ws")).toBe(false);
    engine.dispose();
  });

  it("stops retrying after dispose, resetFiles, discardChanges and a new baseline", async () => {
    const stops: ((engine: SaveEngine) => void)[] = [
      (engine) => engine.dispose(),
      (engine) => engine.resetFiles("ws"),
      (engine) => engine.discardChanges("ws"),
      (engine) => engine.registerFile({ workspaceId: "ws", fileId: "f", content: "s", version: 4 }),
    ];
    for (const stop of stops) {
      const { engine, requests, pageEvents } = setupEngine(async () => {
        throw new TypeError("Failed to fetch");
      });
      engine.markDirty("ws", "f", "v1");
      await engine.flushFile("ws", "f");
      stop(engine);
      pageEvents.dispatchEvent(new Event("online"));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(requests).toHaveLength(1);
      engine.dispose();
    }
  });

  it("gives up on a hanging request after 15 s and then sends the newest text", async () => {
    const onError = vi.fn();
    const { engine, requests } = setupEngine(
      async (request, init) =>
        request.content === "v1" ? hangUntilAborted(init) : savedResponse(request),
      { onError },
    );
    engine.markDirty("ws", "f", "v1");
    const flush = engine.flushFile("ws", "f");
    engine.markDirty("ws", "f", "v2");

    await vi.advanceTimersByTimeAsync(14_900);
    expect(onError).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    await flush;
    expect(onError).toHaveBeenCalledTimes(1);
    expect(engine.getFileState("ws", "f")?.inFlight).toBe(false);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(requests.map((r) => r.content)).toEqual(["v1", "v2"]);
    expect(engine.hasPendingOrFailedChanges("ws")).toBe(false);
    engine.dispose();
  });

  it("also gives up when only the response body hangs", async () => {
    const { engine } = setupEngine(async (_request, init) => {
      const response = new Response("", { status: 200 });
      response.json = () => hangUntilAborted(init);
      return response;
    });
    engine.markDirty("ws", "f", "v1");
    const flush = engine.flushFile("ws", "f");
    await vi.advanceTimersByTimeAsync(15_100);
    await flush;
    expect(engine.getFileState("ws", "f")?.lastFailureKind).toBe("error");
    engine.dispose();
  });

  it("leaves large files more time on slow connections", async () => {
    const onError = vi.fn();
    const { engine } = setupEngine(async (_request, init) => hangUntilAborted(init), { onError });
    engine.markDirty("ws", "f", "x".repeat(320_000));
    void engine.flushFile("ws", "f");
    await vi.advanceTimersByTimeAsync(24_900);
    expect(onError).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(500);
    expect(onError).toHaveBeenCalledTimes(1);
    engine.dispose();
  });

  it("keeps nothing pending when a file gets a new baseline while its save fails", async () => {
    const onError = vi.fn();
    const { engine } = setupEngine(async (_request, init) => hangUntilAborted(init), { onError });
    engine.markDirty("ws", "f", "v1");
    const flush = engine.flushFile("ws", "f");
    engine.registerFile({ workspaceId: "ws", fileId: "f", content: "server", version: 5 });
    await vi.advanceTimersByTimeAsync(15_100);
    await flush;
    expect(engine.hasPendingOrFailedChanges("ws")).toBe(false);
    expect(onError).not.toHaveBeenCalled();
    engine.dispose();
  });

  it("goes on retrying while the page is in the background", async () => {
    let attempt = 0;
    const { engine } = setupEngine(async (request) => {
      attempt += 1;
      return attempt === 1 ? new Response("", { status: 503 }) : savedResponse(request);
    });
    engine.markDirty("ws", "f", "v1");
    await engine.flushFile("ws", "f");
    await engine.flushPagehide();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(engine.hasPendingOrFailedChanges("ws")).toBe(false);
    engine.dispose();
  });

  it("keeps text typed during an outage planned when the page is hidden", async () => {
    let attempt = 0;
    const { engine } = setupEngine(async (request) => {
      attempt += 1;
      return attempt === 1 ? new Response("", { status: 503 }) : savedResponse(request);
    });
    engine.markDirty("ws", "f", "v1");
    await engine.flushFile("ws", "f");
    engine.markDirty("ws", "f", "v2");
    await engine.flushPagehide();
    await vi.advanceTimersByTimeAsync(SHARED_DEVICE_AUTOSAVE_DEBOUNCE_MS);
    expect(engine.hasPendingOrFailedChanges("ws")).toBe(false);
    engine.dispose();
  });

  it("saves text typed during an outage at once when the connection is back", async () => {
    let online = false;
    const { engine, requests, pageEvents } = setupEngine(async (request) => {
      if (!online) {
        throw new TypeError("Failed to fetch");
      }
      return savedResponse(request);
    });
    engine.markDirty("ws", "f", "v1");
    await engine.flushFile("ws", "f");
    engine.markDirty("ws", "f", "v2");
    online = true;
    pageEvents.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(0);
    expect(requests.map((r) => r.content)).toEqual(["v1", "v2"]);
    expect(engine.hasPendingOrFailedChanges("ws")).toBe(false);
    engine.dispose();
  });

  it("sends files that exceed the keepalive budget as a normal save when the page is hidden", async () => {
    const { engine, requests, keepaliveIds } = setupEngine(async (request) =>
      savedResponse(request),
    );
    engine.registerFile({ workspaceId: "ws", fileId: "big", content: "", version: 1 });
    engine.markDirty("ws", "f", "small");
    engine.markDirty("ws", "big", "x".repeat(60_000));

    const burst = engine.flushPagehide();
    // Both requests must have started before the page is suspended.
    expect(keepaliveIds).toEqual(["ws\u0000f"]);
    expect(requests.map((r) => [r.content.length, r.isKeepalive])).toEqual([[60_000, false]]);

    expect((await burst).droppedByBudget).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(engine.getFileState("ws", "big")?.dirty).toBe(false);
    engine.dispose();
  });

  it("asks before leaving only while a file is unsaved that keepalive cannot carry", async () => {
    const { engine, requests, pageEvents } = setupEngine(async (request) => savedResponse(request));
    const leave = () => {
      const event = new Event("beforeunload", { cancelable: true });
      pageEvents.dispatchEvent(event);
      return event.defaultPrevented;
    };

    engine.markDirty("ws", "f", "small");
    expect(leave()).toBe(false);
    expect(requests).toHaveLength(0);

    engine.markDirty("ws", "f", "x".repeat(60_000));
    expect(leave()).toBe(true);
    // The save runs while the browser shows its question.
    expect(requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(leave()).toBe(false);

    engine.markDirty("ws", "f", "y".repeat(60_000));
    engine.dispose();
    expect(leave()).toBe(false);
  });

  it("asks before leaving while a small file could not be saved, also during its next attempt", async () => {
    let online = false;
    const { engine, requests, pageEvents } = setupEngine(async (request) => {
      if (!online) {
        throw new TypeError("Failed to fetch");
      }
      return savedResponse(request);
    });
    const leave = () => {
      const event = new Event("beforeunload", { cancelable: true });
      // Older browsers only look at returnValue.
      const returnValue = vi.fn();
      Object.defineProperty(event, "returnValue", { set: returnValue });
      pageEvents.dispatchEvent(event);
      expect(returnValue).toHaveBeenCalledTimes(event.defaultPrevented ? 1 : 0);
      return event.defaultPrevented;
    };

    engine.markDirty("ws", "f", "v1");
    await engine.flushFile("ws", "f");
    expect(leave()).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    engine.markDirty("ws", "f", "v2");
    expect(leave()).toBe(true);
    await vi.advanceTimersByTimeAsync(0);

    online = true;
    expect(leave()).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(requests.at(-1)?.content).toBe("v2");
    expect(leave()).toBe(false);
    engine.dispose();
  });

  it("asks before leaving while offline, even if no save has failed yet", async () => {
    const { engine, pageEvents } = setupEngine(async () => {
      throw new TypeError("Failed to fetch");
    });
    engine.markDirty("ws", "f", "v1");
    vi.stubGlobal("navigator", { onLine: false });
    const event = new Event("beforeunload", { cancelable: true });
    pageEvents.dispatchEvent(event);
    vi.unstubAllGlobals();
    expect(event.defaultPrevented).toBe(true);
    engine.dispose();
  });

  it("saves after 10 s at the latest while someone types without a pause", async () => {
    const { engine, requests } = setupEngine(async (request) => savedResponse(request));
    for (let second = 0; second < 25; second += 1) {
      engine.markDirty("ws", "f", `v${second}`);
      await vi.advanceTimersByTimeAsync(500);
      engine.markDirty("ws", "f", `v${second}.5`);
      await vi.advanceTimersByTimeAsync(500);
    }
    expect(requests.map((r) => r.content)).toEqual(["v9.5", "v19.5"]);
    engine.dispose();
  });

  it("keeps unsaved text of an earlier visit until it is put back", async () => {
    const journal = new MemoryOnlyDirtyJournal();
    const { engine } = setupEngine(async (request) => savedResponse(request), {
      dirtyJournal: journal,
    });
    const earlier = {
      workspaceId: "ws",
      fileId: "f",
      content: "earlier",
      expectedVersion: 1,
      clientSessionId: "closed-tab",
      clientSeq: 4,
      updatedAt: 1_000,
    };
    await journal.put(earlier);
    engine.registerFile({ workspaceId: "ws", fileId: "f", content: "server", version: 1 });
    engine.resetFiles();
    expect(await journal.get("ws", "f")).toEqual(earlier);

    engine.markDirty("ws", "f", "earlier", earlier.updatedAt);
    expect((await journal.get("ws", "f"))?.updatedAt).toBe(1_000);
    await engine.flushAll();
    expect(await journal.listAll()).toEqual([]);
    engine.dispose();
  });

  it("does not save on every key while typing on during an outage", async () => {
    const { engine, requests } = setupEngine(async () => new Response("", { status: 503 }));
    for (let i = 0; i < 100; i += 1) {
      engine.markDirty("ws", "f", `v${i}`);
      await vi.advanceTimersByTimeAsync(200);
    }
    expect(requests.length).toBeLessThanOrEqual(2);
    engine.dispose();
  });

  it("does not ask before leaving when the native app takes over failed saves", async () => {
    const { engine, pageEvents } = setupEngine(
      async () => {
        throw new TypeError("Failed to fetch");
      },
      {
        keepaliveScheduler: new KeepaliveBudgetScheduler({
          nativeAdapter: { isAvailable: () => true, flushOnPagehide: async () => {} },
        }),
      },
    );
    engine.markDirty("ws", "f", "v1");
    await engine.flushFile("ws", "f");
    const event = new Event("beforeunload", { cancelable: true });
    pageEvents.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    engine.dispose();
  });

  it("sends a hanging save again at once when the connection is back", async () => {
    const onError = vi.fn();
    const { engine, requests, pageEvents } = setupEngine(
      async (request, init) =>
        requests.length === 1 ? hangUntilAborted(init) : savedResponse(request),
      { onError },
    );
    engine.markDirty("ws", "f", "v1");
    const flush = engine.flushFile("ws", "f");
    await vi.advanceTimersByTimeAsync(1_000);
    pageEvents.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(0);
    await flush;

    expect(requests.map((r) => [r.content, r.clientSeq])).toEqual([
      ["v1", 1],
      ["v1", 1],
    ]);
    expect(engine.hasPendingOrFailedChanges("ws")).toBe(false);
    expect(onError).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(requests).toHaveLength(2);
    engine.dispose();
  });

  it("reports an error and tries again later when the server keeps answering stale_client_seq", async () => {
    const onError = vi.fn();
    const { engine, requests } = setupEngine(
      async (request) =>
        request.clientSeq <= 4
          ? jsonResponse(
              { outcome: "stale_client_seq", version: 5, contentSha256: SHA, showcaseOptOut: false },
              409,
            )
          : savedResponse(request),
      { onError },
    );
    engine.markDirty("ws", "f", "v1");
    await engine.flushFile("ws", "f");
    expect(requests.map((r) => r.clientSeq)).toEqual([1, 2, 3, 4]);
    expect(onError).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(requests.at(-1)?.clientSeq).toBe(5);
    expect(engine.hasPendingOrFailedChanges("ws")).toBe(false);
    engine.dispose();
  });

  it("goes on saving when the keepalive request of a hidden page is lost", async () => {
    const { engine, requests, keepaliveIds } = setupEngine(async (request) =>
      savedResponse(request),
    );
    engine.markDirty("ws", "f", "v1");
    await engine.flushPagehide();
    expect(keepaliveIds).toHaveLength(1);
    expect(requests).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(SHARED_DEVICE_AUTOSAVE_DEBOUNCE_MS);
    expect(requests.map((r) => r.clientSeq)).toEqual([1]);
    expect(engine.hasPendingOrFailedChanges("ws")).toBe(false);
    engine.dispose();
  });

  it("does not spend the keepalive budget on a file in conflict", async () => {
    const { engine, requests, keepaliveIds, pageEvents } = setupEngine(async () =>
      jsonResponse(
        { outcome: "conflict", version: 9, contentSha256: SHA, showcaseOptOut: false },
        409,
      ),
    );
    engine.registerFile({ workspaceId: "ws", fileId: "g", content: "", version: 1 });
    engine.markDirty("ws", "f", "x".repeat(40_000));
    await engine.flushFile("ws", "f");
    engine.markDirty("ws", "g", "y".repeat(30_000));

    const event = new Event("beforeunload", { cancelable: true });
    pageEvents.dispatchEvent(event);
    await engine.flushPagehide();
    // Only the first attempt for "f": the other file fits into the keepalive budget.
    expect(requests).toHaveLength(1);
    expect(keepaliveIds).toEqual(["ws\u0000g"]);
    engine.dispose();
  });

  it.each([
    ["HTTP 413", () => new Response("", { status: 413 })],
    ["HTTP 423 without a save result", () => new Response("{}", { status: 423 })],
    ["HTTP 409 without JSON", () => new Response("Locked", { status: 409 })],
    ...(["conflict", "exam_late_save"] as const).map(
      (outcome) =>
        [
          outcome,
          () =>
            jsonResponse({ outcome, version: 9, contentSha256: SHA, showcaseOptOut: false }, 409),
        ] as const,
    ),
  ] as const)("still sends text typed while the previous text was refused (%s)", async (_name, refuse) => {
    const { engine, requests } = setupEngine(async (request) => {
      if (request.content === "v1") {
        engine.markDirty("ws", "f", "v2");
        return refuse();
      }
      return savedResponse(request);
    });
    engine.markDirty("ws", "f", "v1");
    await engine.flushFile("ws", "f");
    expect(requests.map((r) => r.content)).toEqual(["v1", "v2"]);
    expect(engine.hasPendingOrFailedChanges("ws")).toBe(false);
    engine.dispose();
  });

  it("finishes a running save after dispose without reporting it", async () => {
    const answers: ((request: FileSaveRequest) => Response)[] = [
      savedResponse,
      () => new Response("", { status: 503 }),
      ...(["conflict", "exam_late_save", "stale_client_seq"] as const).map(
        (outcome) => () =>
          jsonResponse({ outcome, version: 9, contentSha256: SHA, showcaseOptOut: false }, 409),
      ),
    ];
    for (const answer of answers) {
      const report = vi.fn();
      let signal: AbortSignal | null | undefined;
      const { engine, requests } = setupEngine(
        async (request, init) => {
          signal = init.signal;
          engine.dispose();
          return answer(request);
        },
        {
          onSaved: report,
          onError: report,
          onConflict: report,
          onExamLateSave: report,
          onStaleSeq: report,
        },
      );
      engine.markDirty("ws", "f", "v1");
      await engine.flushFile("ws", "f");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(report).not.toHaveBeenCalled();
      expect(signal?.aborted).toBe(false);
      expect(requests).toHaveLength(1);
    }
  });

  it.each([
    ["saved", 200],
    ["conflict", 409],
  ] as const)("ignores a late answer (%s) after the file got a new baseline", async (outcome, status) => {
    const report = vi.fn();
    let answer: (response: Response) => void = () => {};
    const { engine, requests } = setupEngine(
      (request) =>
        request.content === "v1"
          ? new Promise((resolve) => {
              answer = resolve;
            })
          : Promise.resolve(savedResponse(request)),
      { onSaved: report, onConflict: report },
    );
    engine.markDirty("ws", "f", "v1");
    const flush = engine.flushFile("ws", "f");
    engine.registerFile({ workspaceId: "ws", fileId: "f", content: "server", version: 5 });
    expect(engine.hasPendingOrFailedChanges("ws")).toBe(false);

    answer(
      jsonResponse({ outcome, version: 2, contentSha256: SHA, showcaseOptOut: false }, status),
    );
    await flush;
    expect(report).not.toHaveBeenCalled();
    expect(engine.getFileState("ws", "f")).toMatchObject({
      content: "server",
      expectedVersion: 5,
      lastFailureKind: null,
    });

    engine.markDirty("ws", "f", "v2");
    await engine.flushFile("ws", "f");
    expect(requests.at(-1)).toMatchObject({ content: "v2", expectedVersion: 5 });
    expect(requests.at(-1)?.clientSeq).toBeGreaterThan(requests[0]!.clientSeq);
    engine.dispose();
  });

  it.each([
    ["registerFile alone", () => {}],
    ["resetFiles", (engine) => engine.resetFiles("ws")],
    ["discardChanges", (engine) => engine.discardChanges("ws")],
    ["unregisterFile", (engine) => engine.unregisterFile("ws", "f")],
  ] satisfies [string, (engine: SaveEngine) => void][])("ignores late answers of the native app after the file got a new baseline (%s)", async (
    _name,
    drop,
  ) => {
    for (const outcome of ["saved", "conflict", "exam_late_save", "stale_client_seq"] as const) {
      for (const hasSeq of [true, false]) {
        const report = vi.fn();
        const { engine } = setupEngine(async (request) => savedResponse(request), {
          onSaved: report,
          onConflict: report,
          onExamLateSave: report,
          onStaleSeq: report,
        });
        engine.markDirty("ws", "f", "v1");
        const [snapshot] = engine.collectDirtySnapshots();
        drop(engine);
        engine.registerFile({ workspaceId: "ws", fileId: "f", content: "server", version: 5 });
        await engine.applyNativeSaveAck({
          workspaceId: "ws",
          fileId: "f",
          outcome,
          version: 2,
          savedAt: "2026-12-27T00:00:00.000Z",
          ...(hasSeq ? { clientSeq: snapshot!.clientSeq } : {}),
        });
        expect(report).not.toHaveBeenCalled();
        expect(engine.getFileState("ws", "f")).toMatchObject({
          expectedVersion: 5,
          lastFailureKind: null,
        });
        engine.dispose();
      }
    }
  });

  it.each(["saved", "exam_late_save"] as const)(
    "waits for a pause again after the native app has sent the text (%s)",
    async (outcome) => {
      const { engine, requests } = setupEngine(async (request) => savedResponse(request));
      engine.markDirty("ws", "f", "v1");
      const [snapshot] = engine.collectDirtySnapshots();
      await engine.applyNativeSaveAck({
        workspaceId: "ws",
        fileId: "f",
        outcome,
        version: 2,
        savedAt: "2026-12-27T00:00:00.000Z",
        clientSeq: snapshot!.clientSeq,
      });
      await vi.advanceTimersByTimeAsync(60_000);
      engine.markDirty("ws", "f", "v2");
      await vi.advanceTimersByTimeAsync(engine.debounceMs - 1);
      expect(requests).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(requests.map((request) => request.content)).toEqual(["v2"]);
      engine.dispose();
    },
  );

  it("still hands in what was typed after the native app sent late exam text", async () => {
    const { engine, requests } = setupEngine(async () =>
      jsonResponse(
        { outcome: "exam_late_save", version: 1, contentSha256: SHA, showcaseOptOut: false },
        423,
      ),
    );
    engine.markDirty("ws", "f", "v1");
    const [snapshot] = engine.collectDirtySnapshots();
    engine.markDirty("ws", "f", "v2");
    await engine.applyNativeSaveAck({
      workspaceId: "ws",
      fileId: "f",
      outcome: "exam_late_save",
      version: 1,
      savedAt: "2026-12-27T00:00:00.000Z",
      clientSeq: snapshot!.clientSeq,
    });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(requests.map((request) => request.content)).toEqual(["v2"]);
    expect(engine.getFailureKind("ws")).toBe("frozen");
    engine.dispose();
  });

  it("reports no native save for an old baseline when clearing the journal takes longer", async () => {
    const onSaved = vi.fn();
    const cleared = Promise.withResolvers<void>();
    const journal = new MemoryOnlyDirtyJournal();
    const { engine } = setupEngine(async (request) => savedResponse(request), {
      dirtyJournal: journal,
      onSaved,
    });
    vi.spyOn(journal, "delete").mockReturnValueOnce(cleared.promise);
    engine.markDirty("ws", "f", "v1");
    engine.collectDirtySnapshots();
    const ack = engine.applyNativeSaveAck({
      workspaceId: "ws",
      fileId: "f",
      outcome: "saved",
      version: 2,
      savedAt: "2026-12-27T00:00:00.000Z",
    });
    engine.registerFile({ workspaceId: "ws", fileId: "f", content: "server", version: 5 });
    cleared.resolve();
    await ack;
    expect(onSaved).not.toHaveBeenCalled();
    engine.dispose();
  });

  it("reports nothing for an old baseline when clearing the journal takes longer", async () => {
    for (const isCleared of [true, false]) {
      const report = vi.fn();
      const cleared = Promise.withResolvers<void>();
      const journal = new MemoryOnlyDirtyJournal();
      const { engine } = setupEngine(async (request) => savedResponse(request), {
        dirtyJournal: journal,
        onSaved: report,
        onError: report,
      });
      vi.spyOn(journal, "delete").mockReturnValueOnce(cleared.promise);
      engine.markDirty("ws", "f", "v1");
      const flush = engine.flushFile("ws", "f");
      await vi.advanceTimersByTimeAsync(0);
      expect(journal.delete).toHaveBeenCalledTimes(1);
      engine.registerFile({ workspaceId: "ws", fileId: "f", content: "server", version: 5 });
      if (isCleared) {
        cleared.resolve();
      } else {
        cleared.reject(new Error("journal unavailable"));
      }
      await flush;
      expect(report).not.toHaveBeenCalled();
      engine.dispose();
    }
  });

  it("starts afresh after a conflict that followed failed attempts", async () => {
    let attempt = 0;
    const { engine, requests, pageEvents } = setupEngine(
      async () => {
        attempt += 1;
        return attempt === 3
          ? jsonResponse(
              { outcome: "conflict", version: 9, contentSha256: SHA, showcaseOptOut: false },
              409,
            )
          : new Response("", { status: 503 });
      },
      { random: () => 1 },
    );
    engine.markDirty("ws", "f", "v1");
    await engine.flushFile("ws", "f");
    await vi.advanceTimersByTimeAsync(4_000 + 8_000);
    expect(engine.getFileState("ws", "f")?.lastFailureKind).toBe("conflict");

    engine.resolveConflict("ws", "f", "merged", 9, "server");
    expect(engine.getFileState("ws", "f")).toMatchObject({
      content: "merged",
      savedContent: "server",
      expectedVersion: 9,
    });
    const event = new Event("beforeunload", { cancelable: true });
    pageEvents.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);

    await engine.flushFile("ws", "f");
    expect(requests).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(requests).toHaveLength(5);
    engine.dispose();
  });

  it("keeps a conflict until it is decided, also while typing and without a connection", async () => {
    let isOnline = true;
    const onError = vi.fn();
    const { engine, requests, pageEvents } = setupEngine(
      async () => {
        if (!isOnline) {
          throw new TypeError("Failed to fetch");
        }
        return jsonResponse(
          { outcome: "conflict", version: 9, contentSha256: SHA, showcaseOptOut: false },
          409,
        );
      },
      { onError },
    );
    engine.markDirty("ws", "f", "v1");
    await engine.flushAll("ws");
    engine.markDirty("ws", "f", "v2");
    const event = new Event("beforeunload", { cancelable: true });
    pageEvents.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(requests).toHaveLength(1);

    isOnline = false;
    const result = await engine.flushAll("ws", { retryConflicts: true });
    expect(result.conflictFileIds).toEqual(["f"]);
    expect(engine.getFileState("ws", "f")).toMatchObject({
      content: "v2",
      lastFailureKind: "conflict",
    });
    expect(onError).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(requests).toHaveLength(2);
    engine.dispose();
  });

  it("waits for a conflict that is just being tried again", async () => {
    let answer = Promise.withResolvers<Response>();
    const { engine } = setupEngine(() => answer.promise);
    const conflict = () =>
      jsonResponse(
        { outcome: "conflict", version: 9, contentSha256: SHA, showcaseOptOut: false },
        409,
      );
    engine.markDirty("ws", "f", "v1");
    answer.resolve(conflict());
    await engine.flushAll("ws");

    answer = Promise.withResolvers<Response>();
    const retry = engine.flushAll("ws", { retryConflicts: true });
    const isDone = vi.fn();
    const other = engine.flushAll("ws").then(isDone);
    await vi.advanceTimersByTimeAsync(10);
    expect(isDone).not.toHaveBeenCalled();
    answer.resolve(conflict());
    await Promise.all([retry, other]);
    expect(engine.getFileState("ws", "f")?.inFlight).toBe(false);
    engine.dispose();
  });

  it("keeps the text of a pair session when the page goes into the background", async () => {
    const { engine } = setupEngine(async () => new Response("", { status: 500 }));
    const flush = vi.fn(async () => {});
    engine.setSharedFiles({
      workspaceId: "ws",
      list: () => [],
      get: () => undefined,
      setText: () => {},
      flush,
      remove: () => {},
    });
    await engine.flushPagehide();
    expect(flush).toHaveBeenCalledOnce();
    engine.dispose();
  });

  it("reports during a conflict that the file is locked or gone, but keeps the conflict", async () => {
    let isLocked = false;
    const onError = vi.fn();
    const { engine } = setupEngine(
      async () =>
        isLocked
          ? new Response("", { status: 403 })
          : jsonResponse(
              { outcome: "conflict", version: 9, contentSha256: SHA, showcaseOptOut: false },
              409,
            ),
      { onError },
    );
    engine.markDirty("ws", "f", "v1");
    await engine.flushAll("ws");
    isLocked = true;
    await engine.flushAll("ws", { retryConflicts: true });
    expect(onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ httpStatus: 403 }));
    expect(engine.getFailureKind("ws")).toBe("conflict");
    engine.dispose();
  });

  it("asks before leaving during a conflict, but does not send the refused text again", async () => {
    const { engine, requests, pageEvents } = setupEngine(async () =>
      jsonResponse(
        { outcome: "conflict", version: 9, contentSha256: SHA, showcaseOptOut: false },
        409,
      ),
    );
    engine.markDirty("ws", "f", "x".repeat(60_000));
    await engine.flushFile("ws", "f");
    const event = new Event("beforeunload", { cancelable: true });
    pageEvents.dispatchEvent(event);
    await engine.flushPagehide();
    expect(event.defaultPrevented).toBe(true);
    expect(requests).toHaveLength(1);
    engine.dispose();
  });
});

describe("generateClientSessionUuid", () => {
  const UUID_V4_REGEX =
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

  it("uses crypto.randomUUID() when present", () => {
    const expected = "11111111-2222-4333-8444-555555555555";
    const randomUUID = vi.fn(() => expected);
    const getRandomValues = vi.fn((arr: Uint8Array<ArrayBuffer>) => arr);

    const uuid = generateClientSessionUuid({ randomUUID, getRandomValues });

    expect(uuid).toBe(expected);
    expect(randomUUID).toHaveBeenCalledTimes(1);
    expect(getRandomValues).not.toHaveBeenCalled();
  });

  it("generates a valid RFC 4122 v4 UUID via getRandomValues when randomUUID is undefined (non-HTTPS Tailscale HTTP)", () => {
    const getRandomValues = vi.fn((arr: Uint8Array<ArrayBuffer>) => {
      // Fill with deterministic bytes where version/variant bits must be masked and set.
      arr.fill(0xff);
      return arr;
    });

    const uuid = generateClientSessionUuid({
      randomUUID: undefined,
      getRandomValues,
    });

    expect(getRandomValues).toHaveBeenCalledTimes(1);
    expect(uuid).toMatch(UUID_V4_REGEX);
    // All 0xff masked with version 4 (0x4f) and variant 10xx (0xbf):
    expect(uuid).toBe("ffffffff-ffff-4fff-bfff-ffffffffffff");

    // Also verify with real CSPRNG bytes from globalThis.crypto.getRandomValues.
    const realUuid = generateClientSessionUuid({
      randomUUID: undefined,
      getRandomValues: (arr) => globalThis.crypto.getRandomValues(arr),
    });
    expect(realUuid).toMatch(UUID_V4_REGEX);
  });

  it("fails closed when neither randomUUID nor getRandomValues is available", () => {
    expect(() => generateClientSessionUuid({})).toThrow(
      /Cryptographically secure random UUID generation is unavailable/,
    );
    expect(() =>
      generateClientSessionUuid({ randomUUID: undefined, getRandomValues: undefined }),
    ).toThrow(/Cryptographically secure random UUID generation is unavailable/);
    expect(() => generateClientSessionUuid(null)).toThrow(
      /Cryptographically secure random UUID generation is unavailable/,
    );
  });

  it("unregisterFile cancels pending debounce timers, clears DirtyJournal, and prevents 404 saves", async () => {
    vi.useFakeTimers();

    const fetchMock = vi.fn(async () =>
      jsonResponse({
        outcome: "saved",
        version: 2,
        contentSha256: SHA,
        showcaseOptOut: false,
      }),
    );
    const authClient = new AuthClient({
      initialAccessToken: "oides_unregister_test_1234",
      fetch: fetchMock,
    });
    const journal = new MemoryOnlyDirtyJournal();
    const scheduler = new KeepaliveBudgetScheduler({ sendKeepalive: vi.fn() });
    const engine = new SaveEngine({
      sharedDevice: true,
      authClient,
      dirtyJournal: journal,
      keepaliveScheduler: scheduler,
      fetch: fetchMock,
    });

    engine.registerFile({ workspaceId: "ws_1", fileId: "f_keep", content: "a", version: 1 });
    engine.registerFile({ workspaceId: "ws_1", fileId: "f_del", content: "b", version: 1 });

    engine.markDirty("ws_1", "f_del", "edited-before-delete");
    expect(await journal.get("ws_1", "f_del")).toBeDefined();

    engine.unregisterFile("ws_1", "f_del");
    expect(engine.getFileState("ws_1", "f_del")).toBeUndefined();
    expect(engine.getFileState("ws_1", "f_keep")).toBeDefined();
    expect(await journal.get("ws_1", "f_del")).toBeUndefined();

    // Advance past debounce window and call flushAll: deleted file must NEVER be PUT.
    await vi.advanceTimersByTimeAsync(2_000);
    await engine.flushAll();
    expect(fetchMock).not.toHaveBeenCalled();

    // Single-argument overload unregisterFile(fileId) also works cleanly.
    engine.markDirty("ws_1", "f_keep", "edited-2");
    engine.unregisterFile("f_keep");
    expect(engine.getFileState("ws_1", "f_keep")).toBeUndefined();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(fetchMock).not.toHaveBeenCalled();

    engine.dispose();
  });

  it("resetFiles cancels all timers and clears DirtyJournal before re-registering restored files", async () => {
    vi.useFakeTimers();

    const fetchMock = vi.fn(async () =>
      jsonResponse({
        outcome: "saved",
        version: 5,
        contentSha256: SHA,
        showcaseOptOut: false,
      }),
    );
    const authClient = new AuthClient({
      initialAccessToken: "oides_reset_test_1234",
      fetch: fetchMock,
    });
    const journal = new MemoryOnlyDirtyJournal();
    const scheduler = new KeepaliveBudgetScheduler({ sendKeepalive: vi.fn() });
    const engine = new SaveEngine({
      sharedDevice: true,
      authClient,
      dirtyJournal: journal,
      keepaliveScheduler: scheduler,
      fetch: fetchMock,
    });

    engine.registerFile({ workspaceId: "ws_1", fileId: "f_1", content: "old", version: 2 });
    engine.registerFile({ workspaceId: "ws_1", fileId: "f_2", content: "temp", version: 1 });
    engine.registerFile({ workspaceId: "ws_2", fileId: "f_other", content: "x", version: 1 });

    engine.markDirty("ws_1", "f_1", "dirty-1");
    engine.markDirty("ws_1", "f_2", "dirty-2");
    engine.markDirty("ws_2", "f_other", "dirty-other");

    // Workspace-scoped reset drops only ws_1 files and leaves ws_2 intact.
    engine.resetFiles("ws_1");
    expect(engine.getFileState("ws_1", "f_1")).toBeUndefined();
    expect(engine.getFileState("ws_1", "f_2")).toBeUndefined();
    expect(engine.getFileState("ws_2", "f_other")).toBeDefined();
    expect(await journal.get("ws_1", "f_1")).toBeUndefined();
    expect(await journal.get("ws_1", "f_2")).toBeUndefined();

    // Full reset clears remaining files as well.
    engine.resetFiles();
    expect(engine.getFileState("ws_2", "f_other")).toBeUndefined();
    expect(await journal.get("ws_2", "f_other")).toBeUndefined();

    await vi.advanceTimersByTimeAsync(2_000);
    await engine.flushAll();
    expect(fetchMock).not.toHaveBeenCalled();

    engine.dispose();
  });

  it("flushAll returns structured ok/failed/conflict/frozen result and tracks hasPendingOrFailedChanges (#97)", async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const target = String(url);
      if (target.endsWith("/f_ok")) {
        return jsonResponse({
          outcome: "saved",
          version: 2,
          contentSha256: SHA,
          showcaseOptOut: false,
        });
      }
      if (target.endsWith("/f_503")) {
        return new Response("Service Unavailable", { status: 503 });
      }
      if (target.endsWith("/f_conflict")) {
        return jsonResponse(
          {
            outcome: "conflict",
            version: 5,
            serverVersion: 5,
            serverContent: "server",
            contentSha256: SHA,
            showcaseOptOut: false,
          },
          409,
        );
      }
      return jsonResponse(
        {
          outcome: "exam_late_save",
          version: 3,
          contentSha256: SHA,
          showcaseOptOut: false,
        },
        423,
      );
    });

    const engine = new SaveEngine({
      sharedDevice: true,
      authClient: new AuthClient({ initialAccessToken: "oides_flush_verify_1234" }),
      dirtyJournal: new MemoryOnlyDirtyJournal(),
      keepaliveScheduler: new KeepaliveBudgetScheduler({ sendKeepalive: vi.fn() }),
      fetch: fetchMock,
    });

    engine.registerFile({ workspaceId: "ws_grade", fileId: "f_ok", content: "v1", version: 1 });
    engine.registerFile({ workspaceId: "ws_grade", fileId: "f_503", content: "v1", version: 1 });
    engine.registerFile({ workspaceId: "ws_grade", fileId: "f_conflict", content: "v1", version: 1 });
    engine.registerFile({ workspaceId: "ws_grade", fileId: "f_frozen", content: "v1", version: 1 });
    engine.registerFile({ workspaceId: "ws_other", fileId: "f_other", content: "v1", version: 1 });

    expect(engine.hasPendingOrFailedChanges("ws_grade")).toBe(false);

    engine.markDirty("ws_grade", "f_ok", "v2");
    engine.markDirty("ws_grade", "f_503", "v2");
    engine.markDirty("ws_grade", "f_conflict", "v2");
    engine.markDirty("ws_grade", "f_frozen", "v2");
    expect(engine.hasPendingOrFailedChanges("ws_grade")).toBe(true);
    expect(engine.hasPendingOrFailedChanges("ws_other")).toBe(false);

    const res = await engine.flushAll("ws_grade");
    expect(res.ok).toBe(false);
    expect(res.failedFileIds).toEqual(["f_503"]);
    expect(res.conflictFileIds).toEqual(["f_conflict"]);
    expect(res.frozenFileIds).toEqual(["f_frozen"]);
    expect(engine.hasPendingOrFailedChanges("ws_grade")).toBe(true);
    expect(engine.getFileState("ws_grade", "f_ok")?.dirty).toBe(false);
    expect(engine.getFileState("ws_grade", "f_503")?.lastFailureKind).toBe("error");
    expect(engine.getFileState("ws_grade", "f_conflict")?.lastFailureKind).toBe("conflict");
    expect(engine.getFileState("ws_grade", "f_frozen")?.lastFailureKind).toBe("frozen");

    // Clean workspace flushes with ok === true.
    const otherRes = await engine.flushAll("ws_other");
    expect(otherRes).toEqual({
      ok: true,
      failedFileIds: [],
      conflictFileIds: [],
      frozenFileIds: [],
    });

    engine.dispose();
  });

  it("flushAll recovers to ok === true once a previously 503-failed file succeeds on retry (#97)", async () => {
    let attempts = 0;
    const fetchMock = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) {
        return new Response("Temporarily unavailable", { status: 503 });
      }
      return jsonResponse({
        outcome: "saved",
        version: 2,
        contentSha256: SHA,
        showcaseOptOut: false,
      });
    });

    const engine = new SaveEngine({
      sharedDevice: true,
      authClient: new AuthClient({ initialAccessToken: "oides_retry_verify_1234" }),
      dirtyJournal: new MemoryOnlyDirtyJournal(),
      keepaliveScheduler: new KeepaliveBudgetScheduler({ sendKeepalive: vi.fn() }),
      fetch: fetchMock,
    });

    engine.registerFile({ workspaceId: "ws_1", fileId: "f_1", content: "v1", version: 1 });
    engine.markDirty("ws_1", "f_1", "v2");

    const first = await engine.flushAll("ws_1");
    expect(first.ok).toBe(false);
    expect(first.failedFileIds).toEqual(["f_1"]);
    expect(engine.hasPendingOrFailedChanges("ws_1")).toBe(true);

    const second = await engine.flushAll("ws_1");
    expect(second).toEqual({
      ok: true,
      failedFileIds: [],
      conflictFileIds: [],
      frozenFileIds: [],
    });
    expect(engine.hasPendingOrFailedChanges("ws_1")).toBe(false);

    engine.dispose();
  });
});

describe("SaveEngine requests without an answer (#212)", () => {
  /** Answers only when the test says so; an aborted request fails like the browser's fetch. */
  function createHangingEngine() {
    const requests: {
      readonly body: FileSaveRequest;
      readonly signal: AbortSignal;
      readonly answer: (version: number) => void;
      readonly reply: (response: Response) => void;
      readonly fail: () => void;
    }[] = [];
    const fetchMock = vi.fn(
      (_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          const signal = init!.signal!;
          signal.addEventListener("abort", () => reject(signal.reason));
          requests.push({
            body: JSON.parse(String(init!.body)) as FileSaveRequest,
            signal,
            reply: resolve,
            fail: () => reject(new TypeError("Failed to fetch")),
            answer: (version) =>
              resolve(
                jsonResponse({
                  outcome: "saved",
                  version,
                  contentSha256: SHA,
                  showcaseOptOut: false,
                }),
              ),
          });
        }),
    );
    const sendKeepalive = vi.fn();
    const events = {
      onSaved: vi.fn(),
      onError: vi.fn(),
      onConflict: vi.fn(),
      onExamLateSave: vi.fn(),
    };
    const journal = new MemoryOnlyDirtyJournal();
    const engine = new SaveEngine({
      sharedDevice: true,
      authClient: new AuthClient({ initialAccessToken: "oides_hanging_test_1234" }),
      dirtyJournal: journal,
      keepaliveScheduler: new KeepaliveBudgetScheduler({ sendKeepalive }),
      fetch: fetchMock,
      ...events,
    });
    engine.registerFile({ workspaceId: "ws_1", fileId: "f_1", content: "v1", version: 1 });
    return { engine, requests, events, journal, sendKeepalive };
  }

  it("resendRunningSaves replaces the hanging request by one with the latest text", async () => {
    const { engine, requests, events } = createHangingEngine();
    engine.markDirty("ws_1", "f_1", "v2");
    const flushed = engine.flushAll("ws_1");
    engine.markDirty("ws_1", "f_1", "v3");

    engine.resendRunningSaves("ws_1");
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    expect(requests[0]!.signal.aborted).toBe(true);
    expect(requests[1]!.body).toMatchObject({ content: "v3", expectedVersion: 1, clientSeq: 2 });
    requests[1]!.answer(2);

    expect((await flushed).ok).toBe(true);
    expect(engine.hasPendingOrFailedChanges("ws_1")).toBe(false);
    expect(events.onError).not.toHaveBeenCalled();
    expect(requests).toHaveLength(2);
    engine.dispose();
  });

  it("counts a file as saved after flushAll has joined a running save", async () => {
    const { engine, requests } = createHangingEngine();
    engine.markDirty("ws_1", "f_1", "v2");
    void engine.flushAll("ws_1");
    const joined = engine.flushAll("ws_1");
    requests[0]!.answer(2);
    expect((await joined).ok).toBe(true);
    expect(engine.hasPendingOrFailedChanges("ws_1")).toBe(false);
    engine.dispose();
  });

  const answerWith = (outcome: FileSaveResponse["outcome"], status: number) =>
    jsonResponse({ outcome, version: 2, contentSha256: SHA, showcaseOptOut: false }, status);

  it.each([
    ["onSaved", null, (r) => r.answer(2)],
    ["onError", "error", (r) => r.reply(new Response("", { status: 503 }))],
    ["onError", "error", (r) => r.reply(new Response("{}", { status: 200 }))],
    ["onError", "error", (r) => r.fail()],
    ["onConflict", "conflict", (r) => r.reply(answerWith("conflict", 409))],
    ["onExamLateSave", "frozen", (r) => r.reply(answerWith("exam_late_save", 423))],
  ] satisfies [
    "onSaved" | "onError" | "onConflict" | "onExamLateSave",
    string | null,
    (request: ReturnType<typeof createHangingEngine>["requests"][number]) => void,
  ][])("%s comes once everything is settled, also after flushAll has joined (%s)", async (
    event,
    failure,
    respond,
  ) => {
    const { engine, requests, events } = createHangingEngine();
    const seen: unknown[] = [];
    events[event].mockImplementation(() => {
      const { inFlight, dirty, lastFailureKind } = engine.getFileState("ws_1", "f_1")!;
      const pending = engine.hasPendingOrFailedChanges("ws_1");
      seen.push({ inFlight, dirty, lastFailureKind, pending });
    });
    engine.markDirty("ws_1", "f_1", "v2");
    void engine.flushAll("ws_1");
    const joined = engine.flushAll("ws_1");
    respond(requests[0]!);
    await joined;
    const isFailed = failure !== null;
    expect(seen).toEqual([
      { inFlight: false, dirty: isFailed, lastFailureKind: failure, pending: isFailed },
    ]);
    expect(engine.getFailureKind("ws_1")).toBe(failure);
    expect(requests).toHaveLength(1);
    engine.dispose();
  });

  it("reports a save the server keeps calling outdated as failed", async () => {
    const onError = vi.fn();
    const fetchMock = vi.fn(async () => answerWith("stale_client_seq", 409));
    const engine = new SaveEngine({
      sharedDevice: true,
      authClient: new AuthClient({ initialAccessToken: "oides_outdated_test_1234" }),
      dirtyJournal: new MemoryOnlyDirtyJournal(),
      keepaliveScheduler: new KeepaliveBudgetScheduler({ sendKeepalive: vi.fn() }),
      fetch: fetchMock,
      maxStaleSeqRetries: 1,
      onError,
    });
    engine.markDirty("ws_1", "f_1", "v2");
    expect((await engine.flushAll("ws_1")).failedFileIds).toEqual(["f_1"]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(onError).toHaveBeenCalledTimes(1);
    engine.dispose();
  });

  it("saves text typed while the previous save is being reported, one request at a time", async () => {
    const { engine, requests, events } = createHangingEngine();
    events.onSaved.mockImplementationOnce(() => {
      engine.markDirty("ws_1", "f_1", "v3");
      void engine.flushFile("ws_1", "f_1");
    });
    engine.markDirty("ws_1", "f_1", "v2");
    const flushed = engine.flushAll("ws_1");
    requests[0]!.answer(2);
    expect((await flushed).ok).toBe(false);
    expect(requests.map((request) => request.body.content)).toEqual(["v2", "v3"]);

    engine.markDirty("ws_1", "f_1", "v4");
    const second = engine.flushAll("ws_1");
    expect(requests).toHaveLength(2);
    requests[1]!.answer(3);
    await vi.waitFor(() => expect(requests).toHaveLength(3));
    expect(requests[2]!.body).toMatchObject({ content: "v4", expectedVersion: 3 });
    requests[2]!.answer(4);
    expect((await second).ok).toBe(true);
    engine.dispose();
  });

  it("does not call text saved that was typed while the journal was being cleared", async () => {
    const { engine, requests, events, journal } = createHangingEngine();
    const pending: boolean[] = [];
    events.onSaved.mockImplementation(() => {
      pending.push(engine.hasPendingOrFailedChanges("ws_1"));
    });
    const clear = journal.delete.bind(journal);
    vi.spyOn(journal, "delete").mockImplementationOnce(async (...args) => {
      await clear(...args);
      engine.markDirty("ws_1", "f_1", "v3");
    });
    engine.markDirty("ws_1", "f_1", "v2");
    const flushed = engine.flushAll("ws_1");
    requests[0]!.answer(2);
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    expect(pending).toEqual([true]);
    expect((await journal.listAll()).map((entry) => entry.content)).toEqual(["v3"]);
    requests[1]!.answer(3);
    expect((await flushed).ok).toBe(true);
    expect(pending).toEqual([true, false]);
    engine.dispose();
  });

  it("reports nothing for a file dropped while its save was being completed", async () => {
    const { engine, requests, events, journal } = createHangingEngine();
    vi.spyOn(journal, "delete").mockImplementationOnce(async () => {
      engine.discardChanges("ws_1");
    });
    engine.markDirty("ws_1", "f_1", "v2");
    const flushed = engine.flushAll("ws_1");
    requests[0]!.answer(2);
    await flushed;
    expect(events.onSaved).not.toHaveBeenCalled();
    engine.dispose();
  });

  it("saves on after the same person signed in again in another tab", async () => {
    let csrfToken = "first";
    const saved: string[] = [];
    const fetchMock = async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith("/auth/me")) {
        return Response.json({ principal: { userId: "7" }, csrfToken });
      }
      if (new Headers(init?.headers).get("X-CSRF-Token") !== csrfToken) {
        return Response.json({ code: "csrf_invalid" }, { status: 403 });
      }
      const { content, expectedVersion } = JSON.parse(String(init?.body)) as FileSaveRequest;
      saved.push(content);
      return jsonResponse({
        outcome: "saved",
        version: expectedVersion + 1,
        contentSha256: SHA,
        showcaseOptOut: false,
      });
    };
    const authClient = new AuthClient({ fetch: fetchMock });
    await authClient.fetchMe();
    const onError = vi.fn();
    const engine = new SaveEngine({
      sharedDevice: false,
      authClient,
      dirtyJournal: new MemoryOnlyDirtyJournal(),
      keepaliveScheduler: new KeepaliveBudgetScheduler({ sendKeepalive: vi.fn() }),
      fetch: fetchMock,
      onError,
    });
    for (const fileId of ["1", "2"]) {
      engine.registerFile({ workspaceId: "ws", fileId, content: "", version: 1 });
      engine.markDirty("ws", fileId, `text ${fileId}`);
    }
    csrfToken = "second";
    await engine.flushAll("ws");
    expect(saved.sort()).toEqual(["text 1", "text 2"]);
    expect(onError).not.toHaveBeenCalled();
    engine.dispose();
  });

  it("discardChanges aborts the running request and sends nothing any more", async () => {
    const { engine, requests, events, journal, sendKeepalive } = createHangingEngine();
    engine.markDirty("ws_1", "f_1", "v2");
    const flushed = engine.flushAll("ws_1");

    engine.discardChanges("ws_1");
    expect(requests[0]!.signal.aborted).toBe(true);
    await flushed;
    await engine.flushAll();
    await engine.flushPagehide();
    expect(requests).toHaveLength(1);
    expect(sendKeepalive).not.toHaveBeenCalled();
    expect(engine.collectDirtySnapshots()).toEqual([]);
    expect(await journal.listAll()).toEqual([]);
    expect(events.onSaved).not.toHaveBeenCalled();
    expect(events.onError).not.toHaveBeenCalled();
    engine.dispose();
  });

  it("numbers later edits above a discarded save, so that one arriving late cannot replace them", async () => {
    const { engine, requests } = createHangingEngine();
    engine.markDirty("ws_1", "f_1", "v2");
    engine.markDirty("ws_1", "f_1", "v3");
    void engine.flushAll("ws_1");
    engine.discardChanges("ws_1");

    engine.registerFile({ workspaceId: "ws_1", fileId: "f_1", content: "v1", version: 1 });
    engine.markDirty("ws_1", "f_1", "new");
    void engine.flushAll("ws_1");
    engine.discardChanges("ws_1");

    // Also for an edit that arrives before the file is registered again.
    engine.markDirty("ws_1", "f_1", "newer");
    void engine.flushAll("ws_1");
    expect(requests.map((request) => request.body.clientSeq)).toEqual([2, 4, 6]);
    engine.dispose();
  });
});
