import { afterEach, describe, expect, it, vi } from "vitest";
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
    expect(requests.map((request) => request.body.clientSeq)).toEqual([2, 3, 4]);
    engine.dispose();
  });
});
