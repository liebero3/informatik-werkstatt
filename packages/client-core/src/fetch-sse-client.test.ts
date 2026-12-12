import { afterEach, describe, expect, it, vi } from "vitest";
import type { RealtimeEvent } from "@oide/contracts";
import { AuthClient } from "./auth-client.js";
import {
  FetchSSEClient,
  SseParser,
  type SseMessage,
  type VisibilitySource,
} from "./fetch-sse-client.js";

const encoder = new TextEncoder();

interface ControllableStream {
  readonly stream: ReadableStream<Uint8Array>;
  push(text: string): void;
  close(): void;
}

function createControllableStream(onCancel?: () => Promise<void> | void): ControllableStream {
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller;
    },
    async cancel() {
      await onCancel?.();
    },
  });

  return {
    stream,
    push(text: string) {
      controllerRef?.enqueue(encoder.encode(text));
    },
    close() {
      controllerRef?.close();
    },
  };
}

function createMockVisibilitySource(initialHidden = false): {
  source: VisibilitySource;
  setHidden(hidden: boolean): void;
} {
  let hidden = initialHidden;
  const listeners = new Set<(h: boolean) => void>();

  return {
    source: {
      get isHidden() {
        return hidden;
      },
      subscribe(listener: (h: boolean) => void) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
    setHidden(next: boolean) {
      hidden = next;
      for (const listener of listeners) {
        listener(hidden);
      }
    },
  };
}

describe("SseParser", () => {
  it("parses multi-line data, id, event, retry, and comments across arbitrary chunk boundaries", () => {
    const messages: SseMessage[] = [];
    const comments: string[] = [];
    const retries: number[] = [];

    const parser = new SseParser({
      onMessage: (m) => messages.push(m),
      onComment: (c) => comments.push(c),
      onRetry: (r) => retries.push(r),
    });

    // Split right in the middle of CRLF, fields, and multi-line data.
    parser.feedText(": hb\r\nre");
    parser.feedText("try: 2500\nid: evt-1\nevent: workspace.saved\r");
    parser.feedText("\ndata: line one\ndata: line two\n\n");

    expect(comments).toEqual(["hb"]);
    expect(retries).toEqual([2500]);
    expect(messages).toEqual([
      {
        id: "evt-1",
        event: "workspace.saved",
        data: "line one\nline two",
      },
    ]);
    expect(parser.getLastEventId()).toBe("evt-1");
  });
});

describe("FetchSSEClient", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("WEBKIT TEARDOWN INVARIANT: disconnect() ALWAYS calls await reader.cancel() STRICTLY BEFORE abortController.abort()", async () => {
    const callOrder: string[] = [];

    const controllable = createControllableStream(async () => {
      callOrder.push("reader.cancel:start");
      // Simulate async cancel resolution to prove abort() awaits cancel() completion!
      await Promise.resolve();
      callOrder.push("reader.cancel:done");
    });

    const fetchMock = vi.fn(async () => new Response(controllable.stream, { status: 200 }));

    const client = new FetchSSEClient({
      fetch: fetchMock,
      createAbortController: () => {
        const controller = new AbortController();
        const origAbort = controller.abort.bind(controller);
        controller.abort = (...args: Parameters<AbortController["abort"]>) => {
          callOrder.push("abortController.abort");
          return origAbort(...args);
        };
        return controller;
      },
    });

    client.connect();
    // Let fetch resolve and reader loop start.
    await Promise.resolve();
    await Promise.resolve();

    expect(client.getStatus()).toBe("open");

    await client.disconnect();

    expect(client.getStatus()).toBe("disconnected");
    expect(callOrder).toEqual([
      "reader.cancel:start",
      "reader.cancel:done",
      "abortController.abort",
    ]);
  });

  it("sends Authorization: Bearer and Last-Event-ID via headers (never in URL) and reconnects cleanly", async () => {
    vi.useFakeTimers();

    const capturedRequests: Array<{ url: string; headers: Record<string, string> }> = [];
    const streams: ControllableStream[] = [];

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      capturedRequests.push({ url, headers: { ...headers } });
      const s = createControllableStream();
      streams.push(s);
      return new Response(s.stream, { status: 200 });
    });

    const authClient = new AuthClient({
      initialAccessToken: "oides_secret_sse_token_999",
    });

    const receivedEvents: RealtimeEvent[] = [];
    const client = new FetchSSEClient({
      baseUrl: "https://ide.example.test",
      topics: ["workspace:ws_1"],
      authClient,
      fetch: fetchMock,
      baseBackoffMs: 500,
      random: () => 0.5, // deterministic Full-Jitter = 250 ms
      onEvent: (ev) => receivedEvents.push(ev),
    });

    client.connect();
    await vi.advanceTimersByTimeAsync(0);

    // Push a workspace.saved event with id=42, then close stream to trigger reconnect.
    streams[0]?.push(
      `id: 42\nevent: workspace.saved\ndata: ${JSON.stringify({
        type: "workspace.saved",
        workspaceId: "ws_1",
        fileId: "f_1",
        version: 3,
        contentSha256: "b".repeat(64),
      })}\n\n`,
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(receivedEvents).toHaveLength(1);
    expect(client.getLastEventId()).toBe("42");

    // Token MUST NEVER appear in URL.
    expect(capturedRequests[0]?.url).toBe(
      "https://ide.example.test/api/v2/realtime/stream?topics=workspace%3Aws_1",
    );
    expect(capturedRequests[0]?.url).not.toContain("oides_");
    expect(capturedRequests[0]?.headers["Authorization"]).toBe(
      "Bearer oides_secret_sse_token_999",
    );

    // Close first stream -> triggers reconnect after 250 ms with Last-Event-ID: 42.
    streams[0]?.close();
    await vi.advanceTimersByTimeAsync(300);

    expect(capturedRequests).toHaveLength(2);
    expect(capturedRequests[1]?.headers["Last-Event-ID"]).toBe("42");

    await client.disconnect();
  });

  it("performs proactive 9-second hidden teardown and reconnects with Last-Event-ID when visible again", async () => {
    vi.useFakeTimers();

    const visibility = createMockVisibilitySource(false);
    const streams: ControllableStream[] = [];
    const capturedHeaders: Array<Record<string, string>> = [];

    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      capturedHeaders.push({ ...((init?.headers ?? {}) as Record<string, string>) });
      const s = createControllableStream();
      streams.push(s);
      return new Response(s.stream, { status: 200 });
    });

    const client = new FetchSSEClient({
      fetch: fetchMock,
      visibilitySource: visibility.source,
      hiddenTeardownMs: 9_000,
    });

    client.connect();
    await vi.advanceTimersByTimeAsync(0);
    streams[0]?.push("id: evt-99\ndata: {\"type\":\"beamer.optout\",\"workspaceId\":\"w1\",\"optedOut\":true}\n\n");
    await vi.advanceTimersByTimeAsync(0);

    // Tab becomes hidden: still open at 8999 ms, torn down at 9000 ms.
    visibility.setHidden(true);
    await vi.advanceTimersByTimeAsync(8_999);
    expect(client.getStatus()).toBe("open");

    await vi.advanceTimersByTimeAsync(1);
    expect(client.getStatus()).toBe("paused_hidden");

    // Tab returns to foreground -> immediate reconnect with Last-Event-ID: evt-99.
    visibility.setHidden(false);
    await vi.advanceTimersByTimeAsync(0);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(capturedHeaders[1]?.["Last-Event-ID"]).toBe("evt-99");
    expect(client.getStatus()).toBe("open");

    await client.disconnect();
  });

  it("resets 35-second heartbeat watchdog on ': hb' comments and reconnects if silent for 35 seconds", async () => {
    vi.useFakeTimers();

    const streams: ControllableStream[] = [];
    const fetchMock = vi.fn(async () => {
      const s = createControllableStream();
      streams.push(s);
      return new Response(s.stream, { status: 200 });
    });

    const comments: string[] = [];
    const client = new FetchSSEClient({
      fetch: fetchMock,
      heartbeatWatchdogMs: 35_000,
      baseBackoffMs: 1_000,
      random: () => 0.1, // 100 ms reconnect
      onComment: (c) => comments.push(c),
    });

    client.connect();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // After 20 s, server sends `: hb` comment -> resets 35 s watchdog!
    await vi.advanceTimersByTimeAsync(20_000);
    streams[0]?.push(": hb\n");
    await vi.advanceTimersByTimeAsync(0);
    expect(comments).toEqual(["hb"]);

    // Another 20 s passes (40 s total, but only 20 s since `: hb`) -> still open!
    await vi.advanceTimersByTimeAsync(20_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(client.getStatus()).toBe("open");

    // Another 15 s passes (35 s since `: hb`) + 150 ms backoff -> watchdog fires & reconnects!
    await vi.advanceTimersByTimeAsync(15_200);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await client.disconnect();
  });

  it("stops reconnecting permanently when receiving stream.evicted", async () => {
    vi.useFakeTimers();

    const streams: ControllableStream[] = [];
    const fetchMock = vi.fn(async () => {
      const s = createControllableStream();
      streams.push(s);
      return new Response(s.stream, { status: 200 });
    });

    const evictedReasons: string[] = [];
    const client = new FetchSSEClient({
      fetch: fetchMock,
      baseBackoffMs: 100,
      random: () => 0,
      onEvicted: (reason) => evictedReasons.push(reason),
    });

    client.connect();
    await vi.advanceTimersByTimeAsync(0);

    streams[0]?.push(
      `event: stream.evicted\ndata: ${JSON.stringify({
        type: "stream.evicted",
        reason: "lru_limit",
      })}\n\n`,
    );
    await vi.advanceTimersByTimeAsync(10_000);

    expect(evictedReasons).toEqual(["lru_limit"]);
    expect(client.getStatus()).toBe("evicted");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await client.disconnect();
  });

  it("suppresses trailing events/comments in the same TCP chunk after stream.evicted and leaks zero timers", async () => {
    vi.useFakeTimers();

    const streams: ControllableStream[] = [];
    const fetchMock = vi.fn(async () => {
      const s = createControllableStream();
      streams.push(s);
      return new Response(s.stream, { status: 200 });
    });

    const messages: SseMessage[] = [];
    const comments: string[] = [];
    const evicted: string[] = [];

    const client = new FetchSSEClient({
      fetch: fetchMock,
      heartbeatWatchdogMs: 35_000,
      onMessage: (m) => messages.push(m),
      onComment: (c) => comments.push(c),
      onEvicted: (r) => evicted.push(r),
    });

    client.connect();
    await vi.advanceTimersByTimeAsync(0);

    // Single chunk containing stream.evicted FOLLOWED by a trailing comment and event.
    streams[0]?.push(
      `event: stream.evicted\ndata: ${JSON.stringify({
        type: "stream.evicted",
        reason: "session_revoked",
      })}\n\n: hb\n\nid: trailing-1\ndata: {"type":"beamer.optout","workspaceId":"w1","optedOut":true}\n\n`,
    );
    await vi.advanceTimersByTimeAsync(0);

    expect(evicted).toEqual(["session_revoked"]);
    expect(messages).toHaveLength(1);
    expect(comments).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);

    await client.disconnect();
  });

  it("tears down a newer stream cleanly even when a prior teardown is still awaiting reader.cancel()", async () => {
    const callOrder: string[] = [];
    let finishFirstCancel!: () => void;
    const firstCancelBarrier = new Promise<void>((resolve) => {
      finishFirstCancel = resolve;
    });

    let streamIndex = 0;
    const visibility = createMockVisibilitySource(false);

    const fetchMock = vi.fn(async () => {
      const idx = streamIndex;
      streamIndex += 1;
      const s = createControllableStream(async () => {
        callOrder.push(`cancel-${idx}:start`);
        if (idx === 0) {
          await firstCancelBarrier;
        }
        callOrder.push(`cancel-${idx}:done`);
      });
      return new Response(s.stream, { status: 200 });
    });

    let abortIndex = 0;
    const client = new FetchSSEClient({
      fetch: fetchMock,
      visibilitySource: visibility.source,
      hiddenTeardownMs: 10,
      createAbortController: () => {
        const idx = abortIndex;
        abortIndex += 1;
        const controller = new AbortController();
        const origAbort = controller.abort.bind(controller);
        controller.abort = (...args: Parameters<AbortController["abort"]>) => {
          callOrder.push(`abort-${idx}`);
          return origAbort(...args);
        };
        return controller;
      },
    });

    client.connect();
    await Promise.resolve();
    await Promise.resolve();

    // Trigger hidden teardown of stream 0 (blocks on firstCancelBarrier).
    visibility.setHidden(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(callOrder).toEqual(["cancel-0:start"]);

    // Foreground opens stream 1 while stream 0's cancel is STILL in flight.
    visibility.setHidden(false);
    await Promise.resolve();
    await Promise.resolve();

    // Now disconnect() while stream 0's cancel is STILL pending -> MUST also tear down stream 1!
    const disconnectPromise = client.disconnect();
    await new Promise((r) => setTimeout(r, 0));

    expect(callOrder).toContain("cancel-1:start");
    expect(callOrder).toContain("cancel-1:done");
    expect(callOrder).toContain("abort-1");
    expect(callOrder.indexOf("cancel-1:done")).toBeLessThan(callOrder.indexOf("abort-1"));

    finishFirstCancel();
    await disconnectPromise;

    expect(callOrder).toContain("abort-0");
    expect(callOrder.indexOf("cancel-0:done")).toBeLessThan(callOrder.indexOf("abort-0"));
  });
});
