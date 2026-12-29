import { describe, expect, it, vi } from "vitest";
import type {
  NativeCommandEvent,
  NativeDirtyFileSnapshot,
  NativeEditorContext,
  NativeEnvironment,
  NativeSaveAckEvent,
  OideNativeBridgeV1,
} from "@oide/contracts";
import { AuthClient } from "./auth-client.js";
import { MemoryOnlyDirtyJournal } from "./dirty-journal.js";
import { KeepaliveBudgetScheduler } from "./keepalive-scheduler.js";
import { NativeHostAdapter } from "./native-host-adapter.js";
import {
  SaveEngine,
  type ExamLateSaveEvent,
  type SaveConflictEvent,
  type SaveStaleSeqEvent,
  type SaveSuccessEvent,
} from "./save-engine.js";

interface MockNativeBridgeHarness {
  readonly bridge: OideNativeBridgeV1;
  readonly authTokens: Array<string | null>;
  readonly editorContexts: NativeEditorContext[];
  readonly flushSpy: ReturnType<typeof vi.fn<() => Promise<{ readonly flushedCount: number; readonly remainingCount: number }>>>;
  readonly wipeSpy: ReturnType<typeof vi.fn<() => Promise<void>>>;
  collectDirty(): readonly NativeDirtyFileSnapshot[];
  emitAck(ack: NativeSaveAckEvent): void;
  emitCommand(command: string): void;
  emitInsertText(text: string): void;
  getListenerCounts(): {
    readonly commands: number;
    readonly insertText: number;
    readonly saveAck: number;
  };
}

function createMockNativeBridge(options?: {
  onFlush?: (
    snapshots: readonly NativeDirtyFileSnapshot[],
    emitAck: (ack: NativeSaveAckEvent) => void,
    currentToken: string | null,
  ) => Promise<{ readonly flushedCount: number; readonly remainingCount: number }>;
}): MockNativeBridgeHarness {
  let dirtyCollector: (() => readonly NativeDirtyFileSnapshot[]) | null = null;
  const commandListeners = new Set<(event: NativeCommandEvent) => void>();
  const insertTextListeners = new Set<(text: string) => void>();
  const saveAckListeners = new Set<(ack: NativeSaveAckEvent) => void>();
  const authTokens: Array<string | null> = [];
  const editorContexts: NativeEditorContext[] = [];
  let latestToken: string | null = null;

  const emitAck = (ack: NativeSaveAckEvent) => {
    for (const fn of saveAckListeners) {
      fn(ack);
    }
  };

  const flushSpy = vi.fn(async () => {
    const snapshots = dirtyCollector ? dirtyCollector() : [];
    if (options?.onFlush) {
      return options.onFlush(snapshots, emitAck, latestToken);
    }
    return { flushedCount: snapshots.length, remainingCount: 0 };
  });

  const wipeSpy = vi.fn(async () => {
    latestToken = null;
  });

  const bridge: OideNativeBridgeV1 = {
    protocolVersion: 1,
    getEnvironment: async () => ({
      bridgeVersion: 1,
      platform: "ipados",
      appVersion: "1.0.0",
      osVersion: "18.2",
      deviceMode: "shared_cart",
      sharedDevice: true,
      aacAvailable: true,
      asamFallbackEnabled: true,
      appAttestSupported: true,
    }),
    getDiagnostics: async () => ({
      appVersion: "1.0.0",
      osVersion: "18.2",
      deviceModelClass: "iPad14,3",
      hasHardwareKeyboard: false,
      lockMechanism: "none",
      memoryPressure: "normal",
      pendingOfflineSaves: 0,
    }),
    loginKeycloak: async () => ({ exchangeToken: "tok" }),
    scanQrLogin: async () => ({ rawPayload: "qr" }),
    wipeSharedDevice: wipeSpy,
    setAuthToken: (token: string | null) => {
      latestToken = token;
      authTokens.push(token);
    },
    setEditorContext: (context: NativeEditorContext) => {
      editorContexts.push(context);
    },
    onCommand: (handler) => {
      commandListeners.add(handler);
      return () => {
        commandListeners.delete(handler);
      };
    },
    onInsertText: (handler) => {
      insertTextListeners.add(handler);
      return () => {
        insertTextListeners.delete(handler);
      };
    },
    registerDirtyCollector: (collector) => {
      dirtyCollector = collector;
    },
    onNativeSaveAck: (handler) => {
      saveAckListeners.add(handler);
      return () => {
        saveAckListeners.delete(handler);
      };
    },
    flushPendingOfflineSaves: flushSpy,
    startExamFromTicket: async () => {},
    switchExamPart: async () => {},
    submitExamAndUnlock: async () => ({
      receipt: "rcpt",
      submittedAt: "2026-12-12T10:00:00Z",
    }),
    claimHotSwapViaQr: async () => ({ examAttemptId: "att_1" }),
    onExamEvent: () => () => {},
  };

  return {
    bridge,
    authTokens,
    editorContexts,
    flushSpy,
    wipeSpy,
    collectDirty: () => (dirtyCollector ? dirtyCollector() : []),
    emitAck,
    emitCommand: (command: string) => {
      const event: NativeCommandEvent = {
        command,
        timestamp: "2026-12-12T10:00:00Z",
      };
      for (const fn of commandListeners) {
        fn(event);
      }
    },
    emitInsertText: (text: string) => {
      for (const fn of insertTextListeners) {
        fn(text);
      }
    },
    getListenerCounts: () => ({
      commands: commandListeners.size,
      insertText: insertTextListeners.size,
      saveAck: saveAckListeners.size,
    }),
  };
}

describe("NativeHostAdapter & SaveEngine background save integration (#110)", () => {
  it("flushes last-second edits across multiple files on pagehide and reconciles partial network loss safely", async () => {
    const uploadedSnapshots: NativeDirtyFileSnapshot[] = [];
    const seenTokens: Array<string | null> = [];
    let networkOnline = false;

    const harness = createMockNativeBridge({
      onFlush: async (snapshots, emitAck, token) => {
        seenTokens.push(token);
        let flushedCount = 0;
        let remainingCount = 0;

        for (const snap of snapshots) {
          uploadedSnapshots.push(snap);
          // Simulate file 1 succeeding while file 2 loses network on first attempt.
          if (snap.fileId === "f1" || networkOnline) {
            flushedCount += 1;
            emitAck({
              workspaceId: snap.workspaceId,
              fileId: snap.fileId,
              outcome: "saved",
              version: snap.expectedVersion + 1,
              savedAt: "2026-12-12T10:01:00Z",
              clientSessionId: snap.clientSessionId,
              clientSeq: snap.clientSeq,
              contentSha256: "a".repeat(64),
              showcaseOptOut: false,
            });
          } else {
            remainingCount += 1;
          }
        }
        return { flushedCount, remainingCount };
      },
    });

    const adapter = new NativeHostAdapter({ oideNative: harness.bridge });
    expect(adapter.isAvailable()).toBe(true);

    const authClient = new AuthClient({
      initialAccessToken: "oides_ram_token_1",
      fetch: vi.fn(),
    });
    const unbindAuth = adapter.bindAuthClient(authClient);
    expect(harness.authTokens).toEqual(["oides_ram_token_1"]);

    const journal = new MemoryOnlyDirtyJournal();
    const savedEvents: SaveSuccessEvent[] = [];
    const scheduler = new KeepaliveBudgetScheduler({ nativeAdapter: adapter });

    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          outcome: "saved",
          version: 3,
          contentSha256: "b".repeat(64),
          showcaseOptOut: false,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const saveEngine = new SaveEngine({
      sharedDevice: true,
      authClient,
      dirtyJournal: journal,
      keepaliveScheduler: scheduler,
      fetch: fetchMock,
      clientSessionId: "sess-a",
      debounceMs: 10_000,
      onSaved: (evt) => savedEvents.push(evt),
    });

    const unbindSave = adapter.bindSaveEngine(saveEngine);

    saveEngine.registerFile({ workspaceId: "ws1", fileId: "f1", content: "v1", version: 1 });
    saveEngine.registerFile({ workspaceId: "ws1", fileId: "f2", content: "v2", version: 2 });

    // Immediate edits right before backgrounding (debounce has NOT fired yet)
    saveEngine.markDirty("ws1", "f1", "class A { int x = 1; }");
    saveEngine.markDirty("ws1", "f2", "class B { int y = 2; }");

    const pagehideResult = await saveEngine.flushPagehide();
    expect(pagehideResult.usedNativeBypass).toBe(true);
    expect(seenTokens).toEqual(["oides_ram_token_1"]);
    expect(uploadedSnapshots).toHaveLength(2);

    // f1 was confirmed saved, f2 failed due to network loss and MUST stay dirty!
    expect(saveEngine.getFileState("ws1", "f1")?.dirty).toBe(false);
    expect(saveEngine.getFileState("ws1", "f1")?.expectedVersion).toBe(2);
    expect(saveEngine.getFileState("ws1", "f2")?.dirty).toBe(true);
    expect(saveEngine.hasPendingOrFailedChanges("ws1")).toBe(true);
    expect(savedEvents.map((e) => e.fileId)).toEqual(["f1"]);
    expect(await journal.listForWorkspace("ws1")).toHaveLength(1);

    // Foreground recovery: network comes back, flushAll retries only f2 and confirms it.
    networkOnline = true;
    const retryResult = await saveEngine.flushAll("ws1");
    expect(retryResult.ok).toBe(true);
    expect(saveEngine.getFileState("ws1", "f2")?.dirty).toBe(false);
    expect(saveEngine.hasPendingOrFailedChanges("ws1")).toBe(false);
    expect(await journal.listForWorkspace("ws1")).toHaveLength(0);

    unbindSave();
    unbindAuth();
    saveEngine.dispose();
    // Unbinding auth clears the in-RAM native token; unbinding save clears collector & listener.
    expect(harness.authTokens).toEqual(["oides_ram_token_1", null]);
    expect(harness.collectDirty()).toEqual([]);
    expect(harness.getListenerCounts().saveAck).toBe(0);
  });

  it("ignores late acks for older edits, replaced SaveEngine sessions, or disposed instances", async () => {
    const harness = createMockNativeBridge();
    const adapter = new NativeHostAdapter({ oideNative: harness.bridge });
    const authClient = new AuthClient({ fetch: vi.fn() });
    const journal = new MemoryOnlyDirtyJournal();
    const scheduler = new KeepaliveBudgetScheduler({ nativeAdapter: adapter });
    const savedA: SaveSuccessEvent[] = [];

    const engineA = new SaveEngine({
      sharedDevice: true,
      authClient,
      dirtyJournal: journal,
      keepaliveScheduler: scheduler,
      fetch: vi.fn(),
      clientSessionId: "sess-old",
      debounceMs: 10_000,
      onSaved: (evt) => savedA.push(evt),
    });

    const unbindA = adapter.bindSaveEngine(engineA);
    engineA.registerFile({ workspaceId: "ws1", fileId: "f1", content: "v1", version: 1 });
    engineA.markDirty("ws1", "f1", "edit-1");

    // Native collects snapshot with clientSeq = 1
    const snap1 = harness.collectDirty();
    expect(snap1).toHaveLength(1);
    expect(snap1[0]?.clientSeq).toBe(1);

    // User types a newer edit (clientSeq = 2) BEFORE late ack for seq 1 arrives
    engineA.markDirty("ws1", "f1", "edit-2");

    harness.emitAck({
      workspaceId: "ws1",
      fileId: "f1",
      outcome: "saved",
      version: 2,
      savedAt: "2026-12-12T10:02:00Z",
      clientSessionId: "sess-old",
      clientSeq: 1,
    });
    await Promise.resolve();

    // Version advances to 2, but dirty MUST remain true and onSaved MUST NOT confirm edit-2!
    expect(engineA.getFileState("ws1", "f1")?.expectedVersion).toBe(2);
    expect(engineA.getFileState("ws1", "f1")?.dirty).toBe(true);
    expect(savedA).toHaveLength(0);

    // Swap to a new session (e.g. next student on shared iPad)
    unbindA();
    engineA.dispose();

    const savedB: SaveSuccessEvent[] = [];
    const engineB = new SaveEngine({
      sharedDevice: true,
      authClient,
      dirtyJournal: new MemoryOnlyDirtyJournal(),
      keepaliveScheduler: scheduler,
      fetch: vi.fn(),
      clientSessionId: "sess-new",
      debounceMs: 10_000,
      onSaved: (evt) => savedB.push(evt),
    });
    const unbindB = adapter.bindSaveEngine(engineB);
    engineB.registerFile({ workspaceId: "ws1", fileId: "f1", content: "fresh", version: 2 });
    engineB.markDirty("ws1", "f1", "student-2-edit");
    harness.collectDirty();

    // Late ack from sess-old arrives while sess-new is active -> MUST be ignored!
    harness.emitAck({
      workspaceId: "ws1",
      fileId: "f1",
      outcome: "saved",
      version: 3,
      savedAt: "2026-12-12T10:03:00Z",
      clientSessionId: "sess-old",
      clientSeq: 1,
    });
    await Promise.resolve();

    expect(engineB.getFileState("ws1", "f1")?.dirty).toBe(true);
    expect(engineB.getFileState("ws1", "f1")?.expectedVersion).toBe(2);
    expect(savedB).toHaveLength(0);

    unbindB();
    engineB.dispose();
  });

  it("propagates 409 conflict, 423 exam_late_save, and stale_client_seq native acks to SaveEngine callbacks", async () => {
    const harness = createMockNativeBridge();
    const adapter = new NativeHostAdapter({ oideNative: harness.bridge });
    const authClient = new AuthClient({ fetch: vi.fn() });
    const scheduler = new KeepaliveBudgetScheduler({ nativeAdapter: adapter });

    const conflicts: SaveConflictEvent[] = [];
    const frozen: ExamLateSaveEvent[] = [];
    const stale: SaveStaleSeqEvent[] = [];

    const saveEngine = new SaveEngine({
      sharedDevice: true,
      authClient,
      dirtyJournal: new MemoryOnlyDirtyJournal(),
      keepaliveScheduler: scheduler,
      fetch: vi.fn(),
      clientSessionId: "sess-err",
      debounceMs: 10_000,
      onConflict: (e) => conflicts.push(e),
      onExamLateSave: (e) => frozen.push(e),
      onStaleSeq: (e) => stale.push(e),
    });

    const unbind = adapter.bindSaveEngine(saveEngine);
    saveEngine.registerFile({ workspaceId: "ws1", fileId: "f1", content: "a", version: 1 });
    saveEngine.registerFile({ workspaceId: "ws1", fileId: "f2", content: "b", version: 1 });
    saveEngine.registerFile({ workspaceId: "ws1", fileId: "f3", content: "c", version: 1 });
    saveEngine.markDirty("ws1", "f1", "local-conflict");
    saveEngine.markDirty("ws1", "f2", "local-frozen");
    saveEngine.markDirty("ws1", "f3", "local-stale");
    harness.collectDirty();

    harness.emitAck({
      workspaceId: "ws1",
      fileId: "f1",
      outcome: "conflict",
      version: 5,
      savedAt: "2026-12-12T10:04:00Z",
      clientSessionId: "sess-err",
      clientSeq: 1,
      serverContent: "server-version-5",
      serverVersion: 5,
      conflictBackupArtifactId: "art_99",
    });

    harness.emitAck({
      workspaceId: "ws1",
      fileId: "f2",
      outcome: "exam_late_save",
      version: 2,
      savedAt: "2026-12-12T10:04:01Z",
      clientSessionId: "sess-err",
      clientSeq: 1,
      contentSha256: "c".repeat(64),
    });

    harness.emitAck({
      workspaceId: "ws1",
      fileId: "f3",
      outcome: "stale_client_seq",
      version: 4,
      savedAt: "2026-12-12T10:04:02Z",
      clientSessionId: "sess-err",
      clientSeq: 1,
    });

    await Promise.resolve();

    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.serverContent).toBe("server-version-5");
    expect(conflicts[0]?.conflictBackupArtifactId).toBe("art_99");
    expect(saveEngine.getFileState("ws1", "f1")?.lastFailureKind).toBe("conflict");

    expect(frozen).toHaveLength(1);
    expect(saveEngine.getFileState("ws1", "f2")?.lastFailureKind).toBe("frozen");

    expect(stale).toHaveLength(1);
    expect(saveEngine.getFileState("ws1", "f3")?.expectedVersion).toBe(4);
    expect(saveEngine.getFileState("ws1", "f3")?.clientSeq).toBe(2);
    expect(saveEngine.getFileState("ws1", "f3")?.dirty).toBe(true);

    // Regression: collectDirtySnapshots() & hasRetryableDirtyChanges() MUST skip conflict/frozen files!
    const retryableSnapshots = harness.collectDirty();
    expect(retryableSnapshots.map((s) => s.fileId)).toEqual(["f3"]);
    expect(saveEngine.hasRetryableDirtyChanges("ws1")).toBe(true);

    // Foreground reconciliation MUST NOT re-upload f1 (conflict) or f2 (frozen)
    const retryFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          outcome: "saved",
          version: 5,
          contentSha256: "d".repeat(64),
          showcaseOptOut: false,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    const reconcileJournal = new MemoryOnlyDirtyJournal();
    const engineReconcile = new SaveEngine({
      sharedDevice: true,
      authClient,
      dirtyJournal: reconcileJournal,
      keepaliveScheduler: scheduler,
      fetch: retryFetch,
      clientSessionId: "sess-reconcile",
      debounceMs: 10_000,
    });
    const unbindReconcile = adapter.bindSaveEngine(engineReconcile);
    engineReconcile.registerFile({ workspaceId: "ws1", fileId: "f1", content: "a", version: 1 });
    engineReconcile.registerFile({ workspaceId: "ws1", fileId: "f2", content: "b", version: 1 });
    engineReconcile.markDirty("ws1", "f1", "conflict-draft");
    engineReconcile.markDirty("ws1", "f2", "frozen-draft");
    harness.collectDirty();
    harness.emitAck({
      workspaceId: "ws1",
      fileId: "f1",
      outcome: "conflict",
      version: 2,
      savedAt: "2026-12-12T10:05:00Z",
      clientSessionId: "sess-reconcile",
      clientSeq: 1,
    });
    harness.emitAck({
      workspaceId: "ws1",
      fileId: "f2",
      outcome: "exam_late_save",
      version: 2,
      savedAt: "2026-12-12T10:05:01Z",
      clientSessionId: "sess-reconcile",
      clientSeq: 1,
    });
    await Promise.resolve();

    expect(harness.collectDirty()).toEqual([]);
    expect(engineReconcile.hasRetryableDirtyChanges("ws1")).toBe(false);
    // The server has the late exam text; the conflict still needs a decision.
    expect((await reconcileJournal.listAll()).map((entry) => entry.fileId)).toEqual(["f1"]);
    await engineReconcile.flushAll("ws1");
    expect(retryFetch).not.toHaveBeenCalled();

    // After resolving conflict (clientSeq advances to 2), late 409 ack for seq=1 MUST be ignored!
    const lateConflicts: SaveConflictEvent[] = [];
    const engineLate = new SaveEngine({
      sharedDevice: true,
      authClient,
      dirtyJournal: new MemoryOnlyDirtyJournal(),
      keepaliveScheduler: scheduler,
      fetch: vi.fn(),
      clientSessionId: "sess-late-409",
      debounceMs: 10_000,
      onConflict: (e) => lateConflicts.push(e),
    });
    const unbindLate = adapter.bindSaveEngine(engineLate);
    engineLate.registerFile({ workspaceId: "ws1", fileId: "f1", content: "v1", version: 1 });
    engineLate.markDirty("ws1", "f1", "edit-1"); // clientSeq = 1
    harness.collectDirty();
    engineLate.resolveConflict("ws1", "f1", "resolved-edit-2", 2, "server"); // clientSeq = 2
    harness.emitAck({
      workspaceId: "ws1",
      fileId: "f1",
      outcome: "conflict",
      version: 2,
      savedAt: "2026-12-12T10:06:00Z",
      clientSessionId: "sess-late-409",
      clientSeq: 1,
    });
    await Promise.resolve();

    expect(lateConflicts).toHaveLength(0);
    expect(engineLate.getFileState("ws1", "f1")?.lastFailureKind).toBeNull();
    expect(engineLate.getFileState("ws1", "f1")?.dirty).toBe(true);

    unbindLate();
    engineLate.dispose();
    unbindReconcile();
    engineReconcile.dispose();
    unbind();
    saveEngine.dispose();
  });

  it("counts the app as shared unless it says otherwise, and a plain browser never", async () => {
    const { bridge } = createMockNativeBridge();
    const isShared = (getEnvironment: OideNativeBridgeV1["getEnvironment"]) =>
      new NativeHostAdapter({ oideNative: { ...bridge, getEnvironment } }).isSharedDevice();
    const environment = await bridge.getEnvironment();
    expect(await isShared(async () => environment)).toBe(true);
    expect(await isShared(async () => ({ ...environment, sharedDevice: false }))).toBe(false);
    expect(await isShared(() => Promise.reject(new Error("no answer")))).toBe(true);
    expect(await isShared(async () => ({}) as NativeEnvironment)).toBe(true);
    expect(await new NativeHostAdapter({}).isSharedDevice()).toBe(false);

    vi.useFakeTimers();
    try {
      const silent = isShared(() => new Promise(() => {}));
      await vi.runAllTimersAsync();
      expect(await silent).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("forwards editor context transitions (java -> python -> web -> blocks) and cleans up command/insert listeners (#111)", () => {
    const harness = createMockNativeBridge();
    const adapter = new NativeHostAdapter({ oideNative: harness.bridge });

    const contexts: NativeEditorContext[] = [
      { moduleKind: "java", readOnly: false, inExam: false, filePath: "Main.java", canRunTests: true, tabSize: 4 },
      { moduleKind: "python", readOnly: false, inExam: false, filePath: "main.py", canRunTests: true, tabSize: 4 },
      { moduleKind: "web", readOnly: false, inExam: false, filePath: "style.css", canRunTests: false, tabSize: 2 },
      { moduleKind: "blocks", readOnly: true, inExam: false, canRunTests: false, tabSize: 2 },
    ];
    for (const ctx of contexts) {
      adapter.setEditorContext(ctx);
    }
    expect(harness.editorContexts).toEqual(contexts);

    const inserted: string[] = [];
    const commands: string[] = [];
    const unsubInsert = adapter.onInsertText((t) => inserted.push(t));
    const unsubCmd = adapter.onCommand((e) => commands.push(e.command));

    harness.emitInsertText("{");
    harness.emitCommand("run");
    harness.emitCommand("commandPalette");
    expect(inserted).toEqual(["{"]);
    expect(commands).toEqual(["run", "commandPalette"]);

    unsubInsert();
    unsubCmd();
    expect(harness.getListenerCounts()).toEqual({ commands: 0, insertText: 0, saveAck: 0 });

    // Events after teardown MUST NOT fire handlers
    harness.emitInsertText("}");
    harness.emitCommand("save");
    expect(inserted).toEqual(["{"]);
    expect(commands).toEqual(["run", "commandPalette"]);
  });
});
