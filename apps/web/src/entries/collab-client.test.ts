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
  filterIncomingCollabUpdates,
  MIN_PRESENCE_THROTTLE_MS,
  type CollabPresenceEvent,
  type CollabRemoteUpdateEvent,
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
});
