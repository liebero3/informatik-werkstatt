import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  CollabFileStateResponse,
  CollabJoinResponse,
  CollabParticipant,
  CollabPushUpdatesResponse,
} from "@oide/contracts";
import type { VisibilitySource } from "@oide/client-core";
import {
  CollabClient,
  CollabClientError,
  consumeReturnLocation,
  createInitialFollowState,
  filterIncomingCollabUpdates,
  jumpOnceToPartner,
  MIN_PRESENCE_THROTTLE_MS,
  pauseFollowOnManualScroll,
  resolveFollowTargetOnPresence,
  startFollowing,
  stopFollowing,
  UNCONFIRMED_PUSH_GRACE_MS,
  type CollabPresenceEvent,
  type CollabRemoteUpdateEvent,
  type CollabSyncStatus,
} from "./collab-client.js";

function createJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function createMockSseStream() {
  const encoder = new TextEncoder();
  let streamController: ReadableStreamDefaultController<Uint8Array> | null =
    null;
  let cancelled = false;

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
    },
    cancel() {
      cancelled = true;
    },
  });

  return {
    response: new Response(body, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    }),
    emit(eventName: string, payload: unknown, id = "1") {
      if (streamController === null) {
        throw new Error("SSE stream not started");
      }
      const chunk = `id: ${id}\nevent: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
      streamController.enqueue(encoder.encode(chunk));
    },
    close() {
      streamController?.close();
    },
    isCancelled() {
      return cancelled;
    },
  };
}

function createMockVisibilitySource(initialHidden = false): VisibilitySource & {
  setHidden(hidden: boolean): void;
} {
  let hidden = initialHidden;
  const listeners = new Set<(h: boolean) => void>();
  return {
    get isHidden() {
      return hidden;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setHidden(nextHidden: boolean) {
      hidden = nextHidden;
      for (const listener of listeners) {
        listener(nextHidden);
      }
    },
  };
}

const SAMPLE_PARTICIPANTS: readonly CollabParticipant[] = [
  {
    userId: "10",
    displayName: "Ada Lovelace",
    role: "driver",
    colorSlot: 0,
    joinedAt: "2026-06-01T10:00:00.000Z",
  },
  {
    userId: "11",
    displayName: "Alan Turing",
    role: "navigator",
    colorSlot: 1,
    joinedAt: "2026-06-01T10:01:00.000Z",
  },
];

describe("CollabClient", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("joins a workspace collab session, subscribes to workspace:<wsId> SSE, and leaves cleanly", async () => {
    const sse = createMockSseStream();
    const sseUrls: string[] = [];
    const apiCalls: Array<{ path: string; method: string }> = [];

    const apiFetch = vi.fn(async (path: string, init?: RequestInit) => {
      apiCalls.push({ path, method: init?.method ?? "GET" });
      if (path.endsWith("/collab/join")) {
        const res: CollabJoinResponse = {
          workspaceId: "42",
          role: "driver",
          colorSlot: 0,
          participants: [...SAMPLE_PARTICIPANTS],
          hasTeacherGuest: false,
        };
        return createJsonResponse(res);
      }
      if (path.endsWith("/collab/leave")) {
        return createJsonResponse({
          workspaceId: "42",
          left: true,
          participants: [],
        });
      }
      return createJsonResponse({}, 404);
    });

    const sseFetch = vi.fn(async (input: string | URL | Request) => {
      sseUrls.push(String(input));
      return sse.response;
    });

    const participantSnapshots: Array<{
      count: number;
      hasTeacherGuest: boolean;
    }> = [];

    const client = new CollabClient({
      workspaceId: "42",
      selfUserId: "10",
      apiFetch,
      sseFetch,
      visibilitySource: createMockVisibilitySource(false),
      onParticipantsChange: (participants, hasTeacherGuest) => {
        participantSnapshots.push({
          count: participants.length,
          hasTeacherGuest,
        });
      },
    });

    const joined = await client.join("driver");
    expect(joined.role).toBe("driver");
    expect(client.isJoined()).toBe(true);
    expect(client.getRole()).toBe("driver");
    expect(client.getParticipants()).toHaveLength(2);
    expect(sseUrls).toHaveLength(1);
    expect(sseUrls[0]).toContain("/api/v2/realtime/stream?topics=workspace%3A42");
    expect(participantSnapshots).toEqual([{ count: 2, hasTeacherGuest: false }]);

    const leaveResult = await client.leave();
    expect(leaveResult?.left).toBe(true);
    expect(client.isJoined()).toBe(false);
    expect(client.getParticipants()).toEqual([]);
    expect(sse.isCancelled()).toBe(true);
    expect(apiCalls).toEqual([
      { path: "/api/v2/workspaces/42/collab/join", method: "POST" },
      { path: "/api/v2/workspaces/42/collab/leave", method: "POST" },
    ]);
  });

  it("pushes updates and automatically resyncs file state on HTTP 409 version mismatch", async () => {
    const sse = createMockSseStream();
    const resyncStates: CollabFileStateResponse[] = [];
    let pushAttempt = 0;

    const apiFetch = vi.fn(async (path: string, init?: RequestInit) => {
      if (path.endsWith("/collab/join")) {
        return createJsonResponse({
          workspaceId: "42",
          role: "driver",
          colorSlot: 0,
          participants: [...SAMPLE_PARTICIPANTS],
          hasTeacherGuest: false,
        });
      }
      if (path.endsWith("/collab/files/7/updates")) {
        pushAttempt += 1;
        if (pushAttempt === 1) {
          const okBody: CollabPushUpdatesResponse = {
            workspaceId: "42",
            fileId: "7",
            version: 3,
            acceptedCount: 1,
          };
          return createJsonResponse(okBody, 200);
        }
        return createJsonResponse(
          { code: "version_mismatch", message: "Stale client version" },
          409,
        );
      }
      if (path.endsWith("/collab/files/7/state")) {
        const stateBody: CollabFileStateResponse = {
          workspaceId: "42",
          fileId: "7",
          version: 9,
          content: "public class Main { // resynced }",
          contentSha256: "a".repeat(64),
          participants: [...SAMPLE_PARTICIPANTS],
        };
        return createJsonResponse(stateBody, 200);
      }
      if (path.endsWith("/collab/leave")) {
        return createJsonResponse({
          workspaceId: "42",
          left: true,
          participants: [],
        });
      }
      throw new Error(`Unexpected request: ${init?.method ?? "GET"} ${path}`);
    });

    const client = new CollabClient({
      workspaceId: "42",
      selfUserId: "10",
      apiFetch,
      sseFetch: vi.fn(async () => sse.response),
      visibilitySource: createMockVisibilitySource(false),
      onResync: (state) => {
        resyncStates.push(state);
      },
    });

    await client.join();

    // First push succeeds (200)
    const okResult = await client.pushUpdates("7", 2, [
      { clientId: "c1", changes: [[0, "x"]] },
    ]);
    expect(okResult.ok).toBe(true);
    if (okResult.ok) {
      expect(okResult.response.version).toBe(3);
    }
    expect(resyncStates).toHaveLength(0);

    // Second push gets 409 -> automatic GET /state + onResync
    const conflictResult = await client.pushUpdates("7", 3, [
      { clientId: "c1", changes: [[0, "y"]] },
    ]);
    expect(conflictResult.ok).toBe(false);
    if (!conflictResult.ok) {
      expect(conflictResult.resynced).toBe(true);
      expect(conflictResult.state.version).toBe(9);
      expect(conflictResult.state.content).toBe(
        "public class Main { // resynced }",
      );
    }
    expect(resyncStates).toHaveLength(1);
    expect(resyncStates[0]?.version).toBe(9);

    await client.destroy();
  });

  it("throttles presence updates to <= 4 Hz (>= 250ms) and flushes the final cursor position", async () => {
    vi.useFakeTimers();
    let nowMs = 1_000;
    const sse = createMockSseStream();
    const sentPayloads: Array<{ fileId: string; anchor: number; head: number }> =
      [];

    const apiFetch = vi.fn(async (path: string, init?: RequestInit) => {
      if (path.endsWith("/collab/join")) {
        return createJsonResponse({
          workspaceId: "42",
          role: "driver",
          colorSlot: 0,
          participants: [...SAMPLE_PARTICIPANTS],
          hasTeacherGuest: false,
        });
      }
      if (path.endsWith("/collab/presence")) {
        sentPayloads.push(
          JSON.parse(String(init?.body)) as {
            fileId: string;
            anchor: number;
            head: number;
          },
        );
        return createJsonResponse({ ok: true });
      }
      if (path.endsWith("/collab/leave")) {
        return createJsonResponse({
          workspaceId: "42",
          left: true,
          participants: [],
        });
      }
      return createJsonResponse({}, 404);
    });

    const client = new CollabClient({
      workspaceId: "42",
      selfUserId: "10",
      apiFetch,
      sseFetch: vi.fn(async () => sse.response),
      visibilitySource: createMockVisibilitySource(false),
      // Even if a caller passes a lower value, client enforces >= 250ms (<= 4Hz).
      presenceThrottleMs: 50,
      now: () => nowMs,
    });

    await client.join();

    // First call sends immediately
    client.sendPresence("7", 1, 1);
    expect(sentPayloads).toEqual([{ fileId: "7", anchor: 1, head: 1 }]);

    // Rapid burst within 250ms window must be coalesced
    nowMs += 40;
    client.sendPresence("7", 2, 5);
    nowMs += 40;
    client.sendPresence("7", 10, 15);
    nowMs += 40;
    client.sendPresence("7", 20, 25);
    expect(sentPayloads).toHaveLength(1);

    // Advance fake timers to complete the 250ms window
    nowMs += MIN_PRESENCE_THROTTLE_MS;
    await vi.advanceTimersByTimeAsync(MIN_PRESENCE_THROTTLE_MS);

    expect(sentPayloads).toEqual([
      { fileId: "7", anchor: 1, head: 1 },
      { fileId: "7", anchor: 20, head: 25 },
    ]);

    await client.destroy();
  });

  it("dispatches SSE collab.update, collab.presence, and collab.participants events", async () => {
    const sse = createMockSseStream();
    const remoteUpdates: CollabRemoteUpdateEvent[] = [];
    const presences: CollabPresenceEvent[] = [];
    let latestTeacherGuest = false;

    const apiFetch = vi.fn(async (path: string) => {
      if (path.endsWith("/collab/join")) {
        return createJsonResponse({
          workspaceId: "42",
          role: "driver",
          colorSlot: 0,
          participants: [...SAMPLE_PARTICIPANTS],
          hasTeacherGuest: false,
        });
      }
      if (path.endsWith("/collab/leave")) {
        return createJsonResponse({
          workspaceId: "42",
          left: true,
          participants: [],
        });
      }
      return createJsonResponse({}, 404);
    });

    const client = new CollabClient({
      workspaceId: "42",
      selfUserId: "10",
      apiFetch,
      sseFetch: vi.fn(async () => sse.response),
      visibilitySource: createMockVisibilitySource(false),
      onRemoteUpdates: (evt) => remoteUpdates.push(evt),
      onPresence: (evt) => presences.push(evt),
      onParticipantsChange: (_participants, hasTeacherGuest) => {
        latestTeacherGuest = hasTeacherGuest;
      },
    });

    await client.join();
    await Promise.resolve();

    // Emit collab.update
    sse.emit(
      "collab.update",
      {
        type: "collab.update",
        workspaceId: "42",
        fileId: "7",
        version: 4,
        updates: [{ clientId: "peer-1", changes: [5, [0, "abc"]] }],
      },
      "101",
    );

    // Emit collab.presence
    sse.emit(
      "collab.presence",
      {
        type: "collab.presence",
        workspaceId: "42",
        fileId: "7",
        userId: "11",
        displayName: "Alan Turing",
        colorSlot: 1,
        role: "navigator",
        anchor: 4,
        head: 12,
      },
      "102",
    );

    // Emit collab.participants with teacher_guest joining and role swap
    sse.emit(
      "collab.participants",
      {
        type: "collab.participants",
        workspaceId: "42",
        participants: [
          {
            userId: "10",
            displayName: "Ada Lovelace",
            role: "navigator",
            colorSlot: 0,
            joinedAt: "2026-06-01T10:00:00.000Z",
          },
          {
            userId: "99",
            displayName: "Fr. Dr. Hopper",
            role: "teacher_guest",
            colorSlot: 2,
            joinedAt: "2026-06-01T10:02:00.000Z",
          },
        ],
        hasTeacherGuest: true,
      },
      "103",
    );

    // Allow stream reader microtasks to flush
    await new Promise((r) => setTimeout(r, 20));

    expect(remoteUpdates).toHaveLength(1);
    expect(remoteUpdates[0]?.version).toBe(4);
    expect(presences).toHaveLength(1);
    expect(presences[0]?.displayName).toBe("Alan Turing");
    expect(presences[0]?.anchor).toBe(4);
    expect(presences[0]?.head).toBe(12);
    expect(latestTeacherGuest).toBe(true);
    expect(client.getHasTeacherGuest()).toBe(true);
    expect(client.getRole()).toBe("navigator");

    await client.destroy();
  });

  it("cleans up session state and disconnects SSE on collab.evicted and stream.evicted", async () => {
    const sse = createMockSseStream();
    const evictedReasons: string[] = [];

    const apiFetch = vi.fn(async (path: string) => {
      if (path.endsWith("/collab/join")) {
        return createJsonResponse({
          workspaceId: "42",
          role: "driver",
          colorSlot: 0,
          participants: [...SAMPLE_PARTICIPANTS],
          hasTeacherGuest: false,
        });
      }
      return createJsonResponse({}, 404);
    });

    const client = new CollabClient({
      workspaceId: "42",
      selfUserId: "10",
      apiFetch,
      sseFetch: vi.fn(async () => sse.response),
      visibilitySource: createMockVisibilitySource(false),
      onEvicted: (reason) => evictedReasons.push(reason),
    });

    await client.join();
    await Promise.resolve();

    sse.emit(
      "collab.evicted",
      {
        workspaceId: "42",
        reason: "exam_started",
      },
      "200",
    );

    await new Promise((r) => setTimeout(r, 20));

    expect(evictedReasons).toEqual(["exam_started"]);
    expect(client.isJoined()).toBe(false);
    expect(client.getParticipants()).toEqual([]);
    expect(sse.isCancelled()).toBe(true);
  });

  it("updates collaborator roles via setRole and surfaces structured errors", async () => {
    const sse = createMockSseStream();
    const apiFetch = vi.fn(async (path: string, init?: RequestInit) => {
      if (path.endsWith("/collab/join")) {
        return createJsonResponse({
          workspaceId: "42",
          role: "driver",
          colorSlot: 0,
          participants: [...SAMPLE_PARTICIPANTS],
          hasTeacherGuest: false,
        });
      }
      if (path.endsWith("/collab/role")) {
        const body = JSON.parse(String(init?.body)) as {
          targetUserId: string;
          role: "driver" | "navigator";
        };
        if (body.targetUserId === "999") {
          return createJsonResponse(
            {
              code: "collab_role_switch_forbidden",
              message: "Only owner or teacher can switch roles",
            },
            403,
          );
        }
        return createJsonResponse({
          workspaceId: "42",
          participants: [
            { ...SAMPLE_PARTICIPANTS[0]!, role: "navigator" },
            { ...SAMPLE_PARTICIPANTS[1]!, role: "driver" },
          ],
        });
      }
      if (path.endsWith("/collab/leave")) {
        return createJsonResponse({
          workspaceId: "42",
          left: true,
          participants: [],
        });
      }
      return createJsonResponse({}, 404);
    });

    const client = new CollabClient({
      workspaceId: "42",
      selfUserId: "10",
      apiFetch,
      sseFetch: vi.fn(async () => sse.response),
      visibilitySource: createMockVisibilitySource(false),
    });

    await client.join();
    const roleRes = await client.setRole("11", "driver");
    expect(roleRes.participants.find((p) => p.userId === "11")?.role).toBe(
      "driver",
    );
    expect(client.getRole()).toBe("navigator");

    await expect(client.setRole("999", "driver")).rejects.toBeInstanceOf(
      CollabClientError,
    );

    await client.destroy();
  });

  it("resyncs active file state when SSE reconnects after hidden teardown", async () => {
    vi.useFakeTimers();
    const visibility = createMockVisibilitySource(false);
    const firstStream = createMockSseStream();
    const secondStream = createMockSseStream();
    let streamCalls = 0;
    const resyncs: CollabFileStateResponse[] = [];

    const apiFetch = vi.fn(async (path: string) => {
      if (path.endsWith("/collab/join")) {
        return createJsonResponse({
          workspaceId: "42",
          role: "driver",
          colorSlot: 0,
          participants: [...SAMPLE_PARTICIPANTS],
          hasTeacherGuest: false,
        });
      }
      if (path.endsWith("/collab/files/7/state")) {
        return createJsonResponse({
          workspaceId: "42",
          fileId: "7",
          version: 12,
          content: "// after reconnect",
          contentSha256: "b".repeat(64),
          participants: [...SAMPLE_PARTICIPANTS],
        });
      }
      if (path.endsWith("/collab/leave")) {
        return createJsonResponse({
          workspaceId: "42",
          left: true,
          participants: [],
        });
      }
      return createJsonResponse({}, 404);
    });

    const client = new CollabClient({
      workspaceId: "42",
      selfUserId: "10",
      apiFetch,
      sseFetch: vi.fn(async () => {
        streamCalls += 1;
        return streamCalls === 1 ? firstStream.response : secondStream.response;
      }),
      visibilitySource: visibility,
      onResync: (state) => resyncs.push(state),
    });

    await client.join();
    client.setActiveFileId("7");
    await vi.advanceTimersByTimeAsync(10);

    // Hide tab for > 9s so FetchSSEClient transitions to paused_hidden
    visibility.setHidden(true);
    await vi.advanceTimersByTimeAsync(9_500);
    expect(firstStream.isCancelled()).toBe(true);

    // Return to foreground -> reconnects -> triggers automatic file state resync
    visibility.setHidden(false);
    await vi.advanceTimersByTimeAsync(20);

    expect(streamCalls).toBe(2);
    expect(resyncs).toHaveLength(1);
    expect(resyncs[0]?.version).toBe(12);
    expect(resyncs[0]?.content).toBe("// after reconnect");

    await client.destroy();
  });

  it("gates incoming updates by syncedVersion (drops own-ACK/replays, slices overlaps, flags genuine gaps)", () => {
    const u1 = { clientId: "c1", changes: [[0, "a"]] };
    const u2 = { clientId: "c1", changes: [1, [0, "b"]] };
    const u3 = { clientId: "c2", changes: [2, [0, "c"]] };

    // Already applied (e.g. own-ACK applied synchronously on HTTP 200, then SSE echo arrives)
    expect(filterIncomingCollabUpdates(5, 5, [u1, u2])).toEqual({
      kind: "already_applied",
    });
    expect(filterIncomingCollabUpdates(7, 5, [u1])).toEqual({
      kind: "already_applied",
    });

    // Contiguous next batch (synced=3, batch covers versions 4..5)
    expect(filterIncomingCollabUpdates(3, 5, [u1, u2])).toEqual({
      kind: "apply",
      updates: [u1, u2],
    });

    // Partial overlap (synced=4, batch covers versions 4..6 -> only v5 and v6 unseen)
    expect(filterIncomingCollabUpdates(4, 6, [u1, u2, u3])).toEqual({
      kind: "apply",
      updates: [u2, u3],
    });

    // Genuine gap (synced=3, batch covers versions 5..6 -> v4 missing)
    expect(filterIncomingCollabUpdates(3, 6, [u1, u2])).toEqual({
      kind: "gap",
    });
  });

  it("supports handover request/respond, ephemeral sessionNote, and enriched presence via REST and SSE (#128)", async () => {
    const sse = createMockSseStream();
    const sentBodies: Array<{ path: string; body: unknown }> = [];

    const apiFetch = vi.fn(async (path: string, init?: RequestInit) => {
      const body =
        typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : null;
      sentBodies.push({ path, body });

      if (path.endsWith("/collab/join")) {
        return createJsonResponse({
          workspaceId: "42",
          role: "navigator",
          colorSlot: 1,
          participants: [...SAMPLE_PARTICIPANTS],
          hasTeacherGuest: false,
          sessionNote: "Startnotiz",
        });
      }
      if (path.endsWith("/collab/handover/request")) {
        return createJsonResponse({
          workspaceId: "42",
          status: "requested",
          pendingHandover: {
            requesterUserId: "11",
            requesterDisplayName: "Alan Turing",
            requestedAt: "2026-06-01T10:05:00.000Z",
          },
          participants: [...SAMPLE_PARTICIPANTS],
        });
      }
      if (path.endsWith("/collab/handover/respond")) {
        return createJsonResponse({
          workspaceId: "42",
          status: "accepted",
          resolvedByUserId: "10",
          newDriverUserId: "11",
          participants: [
            { ...SAMPLE_PARTICIPANTS[0]!, role: "navigator" },
            { ...SAMPLE_PARTICIPANTS[1]!, role: "driver" },
          ],
        });
      }
      if (path.endsWith("/collab/note")) {
        return createJsonResponse({
          workspaceId: "42",
          note: "Randfall testen",
          updatedByUserId: "11",
          updatedByDisplayName: "Alan Turing",
          updatedAt: "2026-06-01T10:06:00.000Z",
        });
      }
      if (path.endsWith("/collab/presence")) {
        return createJsonResponse({ broadcast: true });
      }
      if (path.endsWith("/collab/leave")) {
        return createJsonResponse({
          workspaceId: "42",
          left: true,
          participants: [],
        });
      }
      return createJsonResponse({}, 404);
    });

    const receivedNotes: string[] = [];
    const receivedPresence: CollabPresenceEvent[] = [];
    const handoverStatuses: Array<string | null> = [];

    const client = new CollabClient({
      workspaceId: "42",
      selfUserId: "11",
      apiFetch,
      sseFetch: vi.fn(async () => sse.response),
      visibilitySource: createMockVisibilitySource(false),
      onHandoverChange: (pending) => {
        handoverStatuses.push(pending?.requesterUserId ?? null);
      },
      onSessionNoteChange: (note) => {
        receivedNotes.push(note);
      },
      onPresence: (event) => {
        receivedPresence.push(event);
      },
    });

    await client.join();
    expect(client.getSessionNote()).toBe("Startnotiz");

    await client.requestHandover();
    expect(client.getPendingHandover()?.requesterUserId).toBe("11");

    await client.respondHandover(true, "11");
    expect(client.getPendingHandover()).toBeNull();
    expect(client.getRole()).toBe("driver");

    await client.setSessionNote("Randfall testen");
    expect(client.getSessionNote()).toBe("Randfall testen");

    client.updatePresence({
      fileId: "7",
      anchor: 24,
      head: 28,
      filePath: "Main.java",
      line: 4,
      column: 3,
    });
    const presenceCall = sentBodies.find((c) => c.path.endsWith("/collab/presence"));
    expect(presenceCall?.body).toEqual({
      fileId: "7",
      anchor: 24,
      head: 28,
      filePath: "Main.java",
      line: 4,
      column: 3,
    });

    // SSE delivery for enriched presence, handover, and note
    sse.emit(
      "collab.presence",
      {
        type: "collab.presence",
        workspaceId: "42",
        fileId: "7",
        userId: "10",
        displayName: "Ada Lovelace",
        colorSlot: 0,
        role: "navigator",
        anchor: 15,
        head: 15,
        filePath: "Helper.java",
        line: 9,
        column: 2,
      },
      "2",
    );
    sse.emit(
      "collab.note",
      {
        type: "collab.note",
        workspaceId: "42",
        note: "SSE Notiz",
        updatedByUserId: "10",
        updatedByDisplayName: "Ada Lovelace",
        updatedAt: "2026-06-01T10:07:00.000Z",
      },
      "3",
    );
    await new Promise((r) => setTimeout(r, 20));

    expect(receivedPresence[0]?.filePath).toBe("Helper.java");
    expect(receivedPresence[0]?.line).toBe(9);
    expect(client.getSessionNote()).toBe("SSE Notiz");
    expect(receivedNotes).toContain("SSE Notiz");
    expect(handoverStatuses).toContain("11");

    await client.destroy();
    expect(client.getSessionNote()).toBe("");
    expect(client.getPendingHandover()).toBeNull();
  });

  it("tracks sync status transitions and protects unsent local edits across transient disconnects (#128)", async () => {
    vi.useFakeTimers();
    const firstStream = createMockSseStream();
    const secondStream = createMockSseStream();
    const visibility = createMockVisibilitySource(false);
    const syncStatuses: CollabSyncStatus[] = [];
    let streamCalls = 0;
    let failPushOnce = true;

    const apiFetch = vi.fn(async (path: string) => {
      if (path.endsWith("/collab/join")) {
        return createJsonResponse({
          workspaceId: "42",
          role: "driver",
          colorSlot: 0,
          participants: [...SAMPLE_PARTICIPANTS],
          hasTeacherGuest: false,
        });
      }
      if (path.endsWith("/collab/files/7/updates")) {
        if (failPushOnce) {
          failPushOnce = false;
          throw new TypeError("Network offline");
        }
        return createJsonResponse({
          workspaceId: "42",
          fileId: "7",
          version: 2,
          acceptedCount: 1,
        });
      }
      if (path.endsWith("/collab/files/7/state")) {
        return createJsonResponse({
          workspaceId: "42",
          fileId: "7",
          version: 1,
          content: "// server",
          contentSha256: "b".repeat(64),
          participants: [...SAMPLE_PARTICIPANTS],
        });
      }
      return createJsonResponse({ workspaceId: "42", left: true, participants: [] });
    });

    const client = new CollabClient({
      workspaceId: "42",
      selfUserId: "10",
      apiFetch,
      sseFetch: vi.fn(async () => {
        streamCalls += 1;
        return streamCalls === 1 ? firstStream.response : secondStream.response;
      }),
      visibilitySource: visibility,
      onSyncStatusChange: (status) => syncStatuses.push(status),
    });

    expect(client.getSyncStatus()).toBe("disconnected");
    await client.join();
    client.setActiveFileId("7");
    await vi.advanceTimersByTimeAsync(10);
    expect(client.getSyncStatus()).toBe("synced");

    // Push fails offline -> local unsent edit is buffered in RAM, status moves to reconnecting
    const localUpdate = { clientId: "c1", changes: [[0, "x"]] };
    await expect(client.pushUpdates("7", 1, [localUpdate])).rejects.toThrow(
      "Network offline",
    );
    expect(client.hasPendingLocalEdits("7")).toBe(true);
    expect(client.getBufferedLocalUpdates("7")).toEqual([localUpdate]);
    expect(client.getSyncStatus()).toBe("reconnecting");

    // Reconnect triggers resyncing while preserving buffered local edits
    visibility.setHidden(true);
    await vi.advanceTimersByTimeAsync(9_500);
    visibility.setHidden(false);
    await vi.advanceTimersByTimeAsync(20);
    expect(syncStatuses).toContain("resyncing");
    expect(client.hasPendingLocalEdits("7")).toBe(true);

    // Retry push succeeds -> buffered edits cleared and status returns to synced
    const res = await client.pushUpdates("7", 1, [localUpdate]);
    expect(res.ok).toBe(true);
    expect(client.hasPendingLocalEdits("7")).toBe(false);
    expect(client.getSyncStatus()).toBe("synced");

    await client.destroy();
    expect(client.getSyncStatus()).toBe("disconnected");
  });

  it("reports synced only while no pushed edit is waiting for confirmation", async () => {
    vi.useFakeTimers();
    const sse = createMockSseStream();
    const syncStatuses: CollabSyncStatus[] = [];
    let answerPush: (res: Response) => void = () => {};

    const apiFetch = vi.fn(async (path: string) => {
      if (path.endsWith("/collab/join")) {
        return createJsonResponse({
          workspaceId: "42",
          role: "driver",
          colorSlot: 0,
          participants: [...SAMPLE_PARTICIPANTS],
          hasTeacherGuest: false,
        });
      }
      if (path.endsWith("/collab/files/7/updates")) {
        return new Promise<Response>((resolve) => {
          answerPush = resolve;
        });
      }
      if (path.endsWith("/collab/files/7/state")) {
        return createJsonResponse({
          workspaceId: "42",
          fileId: "7",
          version: 2,
          content: "x",
          participants: [...SAMPLE_PARTICIPANTS],
        });
      }
      return createJsonResponse({ workspaceId: "42", left: true, participants: [] });
    });
    const accepted = () =>
      createJsonResponse({ workspaceId: "42", fileId: "7", version: 2, acceptedCount: 1 });

    const client = new CollabClient({
      workspaceId: "42",
      selfUserId: "10",
      apiFetch,
      sseFetch: vi.fn(async () => sse.response),
      visibilitySource: createMockVisibilitySource(false),
      onSyncStatusChange: (status) => syncStatuses.push(status),
    });
    await client.join();
    await vi.advanceTimersByTimeAsync(10);
    expect(client.getSyncStatus()).toBe("synced");
    const update = { clientId: "c1", changes: [[0, "x"]] };

    // Quick confirmations keep the status calm, however long somebody types.
    syncStatuses.length = 0;
    for (let i = 0; i < 4; i += 1) {
      const quick = client.pushUpdates("7", 1, [update]);
      await vi.advanceTimersByTimeAsync(UNCONFIRMED_PUSH_GRACE_MS - 100);
      answerPush(accepted());
      await quick;
    }
    expect(syncStatuses).toEqual([]);

    // A slow push leaves "synced" until the server confirms it.
    const slow = client.pushUpdates("7", 1, [update]);
    await vi.advanceTimersByTimeAsync(UNCONFIRMED_PUSH_GRACE_MS);
    expect(client.getSyncStatus()).toBe("connected");
    answerPush(accepted());
    await slow;
    expect(client.getSyncStatus()).toBe("synced");

    // A rejected push never reached the server, so the status must not claim it did.
    const rejected = client.pushUpdates("7", 2, [update]);
    answerPush(createJsonResponse({ code: "validation_error", message: "bad" }, 400));
    await expect(rejected).rejects.toThrow("bad");
    expect(client.getSyncStatus()).toBe("connected");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(client.getSyncStatus()).toBe("connected");

    // The next push carries all open edits again.
    const retry = client.pushUpdates("7", 2, [update, update]);
    answerPush(accepted());
    await retry;
    expect(client.getSyncStatus()).toBe("synced");

    // Loading the server text replaces the rejected edit, so nothing is open anymore.
    const replaced = client.pushUpdates("7", 2, [update]);
    answerPush(createJsonResponse({ code: "validation_error", message: "bad" }, 400));
    await expect(replaced).rejects.toThrow("bad");
    expect(client.getSyncStatus()).toBe("connected");
    await client.fetchFileState("7");
    expect(client.getSyncStatus()).toBe("synced");

    await client.destroy();
  });

  it("does not report synced after a resync while another file still has an open edit", async () => {
    vi.useFakeTimers();
    const visibility = createMockVisibilitySource(false);
    let answerHelperPush = () => createJsonResponse({ code: "conflict", message: "old" }, 409);
    const apiFetch = vi.fn(async (path: string) => {
      if (path.endsWith("/collab/join")) {
        return createJsonResponse({
          workspaceId: "42",
          role: "driver",
          colorSlot: 0,
          participants: [...SAMPLE_PARTICIPANTS],
          hasTeacherGuest: false,
        });
      }
      if (path.endsWith("/collab/files/7/updates")) {
        return createJsonResponse({ code: "validation_error", message: "bad" }, 400);
      }
      if (path.endsWith("/collab/files/8/updates")) {
        return answerHelperPush();
      }
      if (path.endsWith("/state")) {
        return createJsonResponse({
          workspaceId: "42",
          fileId: path.includes("/files/7/") ? "7" : "8",
          version: 2,
          content: "x",
          participants: [...SAMPLE_PARTICIPANTS],
        });
      }
      return createJsonResponse({ workspaceId: "42", left: true, participants: [] });
    });
    const client = new CollabClient({
      workspaceId: "42",
      selfUserId: "10",
      apiFetch,
      sseFetch: vi.fn(async () => createMockSseStream().response),
      visibilitySource: visibility,
    });
    await client.join();
    await vi.advanceTimersByTimeAsync(10);
    const update = { clientId: "c1", changes: [[0, "x"]] };

    // File 7 keeps an edit the server refused; the person goes on in file 8.
    await expect(client.pushUpdates("7", 1, [update])).rejects.toThrow("bad");
    await client.fetchFileState("8");
    expect(client.getSyncStatus()).toBe("connected");

    // A version conflict reloads file 8 only.
    expect((await client.pushUpdates("8", 1, [update])).ok).toBe(false);
    expect(client.getSyncStatus()).toBe("connected");

    // So does a reconnect.
    visibility.setHidden(true);
    await vi.advanceTimersByTimeAsync(9_500);
    visibility.setHidden(false);
    await vi.advanceTimersByTimeAsync(20);
    expect(client.getSyncStatus()).toBe("connected");

    // A confirmed push in file 8 says nothing about file 7.
    answerHelperPush = () =>
      createJsonResponse({ workspaceId: "42", fileId: "8", version: 3, acceptedCount: 1 });
    expect((await client.pushUpdates("8", 2, [update])).ok).toBe(true);
    expect(client.getSyncStatus()).toBe("connected");

    // Opening file 7 again shows the server text, so nothing is open anymore.
    await client.fetchFileState("7");
    expect(client.getSyncStatus()).toBe("synced");

    await client.destroy();
  });

  it("manages voluntary FollowState without auto-jumping on mere presence (#128)", () => {
    const partnerPresence = {
      userId: "10",
      fileId: "8",
      filePath: "Helper.java",
      line: 14,
      column: 3,
      anchor: 210,
      head: 210,
    };
    const ownLocation = {
      fileId: "7",
      filePath: "Main.java",
      line: 42,
      anchor: 500,
    };

    // 1. Idle state NEVER jumps on presence alone
    const initial = createInitialFollowState();
    expect(resolveFollowTargetOnPresence(initial, partnerPresence)).toBeNull();

    // 2. Explicit voluntary follow remembers returnLocation and tracks only target user
    const following = startFollowing("10", ownLocation);
    expect(following.mode).toBe("following");
    expect(following.returnLocation).toEqual(ownLocation);
    expect(resolveFollowTargetOnPresence(following, partnerPresence)).toEqual({
      fileId: "8",
      filePath: "Helper.java",
      line: 14,
      column: 3,
      anchor: 210,
      head: 210,
    });
    expect(
      resolveFollowTargetOnPresence(following, { ...partnerPresence, userId: "99" }),
    ).toBeNull();

    // 3. Own scrolling immediately pauses follow while keeping returnLocation
    const paused = pauseFollowOnManualScroll(following);
    expect(paused.mode).toBe("paused");
    expect(paused.returnLocation).toEqual(ownLocation);
    expect(resolveFollowTargetOnPresence(paused, partnerPresence)).toBeNull();

    // 4. Return jump restores own location and resets to idle
    const returned = consumeReturnLocation(paused);
    expect(returned.location).toEqual(ownLocation);
    expect(returned.nextState.mode).toBe("idle");
    expect(returned.nextState.returnLocation).toBeNull();

    // 5. One-shot jump does not enable continuous follow
    const jumped = jumpOnceToPartner(partnerPresence, ownLocation);
    expect(jumped.nextState.mode).toBe("idle");
    expect(jumped.nextState.returnLocation).toEqual(ownLocation);
    expect(jumped.target.filePath).toBe("Helper.java");
    expect(resolveFollowTargetOnPresence(jumped.nextState, partnerPresence)).toBeNull();

    // 6. Explicit stop clears targetUserId while keeping returnLocation
    const stopped = stopFollowing(following);
    expect(stopped.mode).toBe("idle");
    expect(stopped.targetUserId).toBeNull();
    expect(stopped.returnLocation).toEqual(ownLocation);
  });
});
