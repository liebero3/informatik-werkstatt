import {
  OIDE_API_PREFIX,
  type RealtimeEvent,
  type RealtimeTopic,
  type StreamEvictionReason,
} from "@oide/contracts";
import type { AuthClient, FetchLike } from "./auth-client.js";

export const DEFAULT_HIDDEN_TEARDOWN_MS = 9_000 as const;
export const DEFAULT_HEARTBEAT_WATCHDOG_MS = 35_000 as const;
export const DEFAULT_BASE_BACKOFF_MS = 1_000 as const;
export const DEFAULT_MAX_BACKOFF_MS = 30_000 as const;

export type FetchSseStatus =
  | "idle"
  | "connecting"
  | "open"
  | "reconnecting"
  | "paused_hidden"
  | "evicted"
  | "disconnected";

/**
 * Raw parsed Server-Sent Event frame.
 */
export interface SseMessage {
  readonly id: string | null;
  readonly event: string;
  readonly data: string;
}

/**
 * Injectable visibility adapter (wraps `document.hidden` / `visibilitychange` in browsers,
 * or a deterministic mock in Node 26 / Vitest).
 */
export interface VisibilitySource {
  readonly isHidden: boolean;
  subscribe(listener: (hidden: boolean) => void): () => void;
}

export interface FetchSseClientOptions {
  readonly baseUrl?: string;
  readonly topics?: readonly RealtimeTopic[];
  readonly authClient?: AuthClient;
  readonly getHeaders?: () => Record<string, string>;
  readonly getCredentialsMode?: () => RequestCredentials;
  readonly fetch?: FetchLike;
  readonly createAbortController?: () => AbortController;
  readonly visibilitySource?: VisibilitySource;
  readonly hiddenTeardownMs?: number;
  readonly heartbeatWatchdogMs?: number;
  readonly baseBackoffMs?: number;
  readonly maxBackoffMs?: number;
  readonly random?: () => number;
  readonly initialLastEventId?: string | null;
  readonly onMessage?: (message: SseMessage) => void;
  readonly onEvent?: (event: RealtimeEvent, raw: SseMessage) => void;
  readonly onComment?: (comment: string) => void;
  readonly onStatusChange?: (status: FetchSseStatus) => void;
  readonly onEvicted?: (reason: StreamEvictionReason | string) => void;
  readonly onError?: (error: unknown) => void;
}

export interface SseParserCallbacks {
  readonly onMessage: (message: SseMessage) => void;
  readonly onComment?: (comment: string) => void;
  readonly onRetry?: (retryMs: number) => void;
}

/**
 * Spec-compliant incremental Server-Sent Events parser supporting arbitrary UTF-8 chunk
 * boundaries, `\r\n` / `\n` / `\r` line endings, multi-line `data:`, `id:`, `event:`,
 * `retry:`, and comment lines (`: hb`).
 */
export class SseParser {
  private readonly decoder = new TextDecoder("utf-8");
  private readonly callbacks: SseParserCallbacks;
  private lineBuffer = "";
  private pendingCarriageReturn = false;
  private eventName = "";
  private dataLines: string[] = [];
  private lastEventId: string | null = null;
  private hasSeenBom = false;

  constructor(callbacks: SseParserCallbacks, initialLastEventId: string | null = null) {
    this.callbacks = callbacks;
    this.lastEventId = initialLastEventId;
  }

  getLastEventId(): string | null {
    return this.lastEventId;
  }

  feed(chunk: Uint8Array): void {
    const decoded = this.decoder.decode(chunk, { stream: true });
    this.feedText(decoded);
  }

  feedText(text: string): void {
    if (text.length === 0) {
      return;
    }

    let input = text;
    if (!this.hasSeenBom) {
      this.hasSeenBom = true;
      if (input.startsWith("\uFEFF")) {
        input = input.slice(1);
      }
    }

    for (let i = 0; i < input.length; i += 1) {
      const ch = input[i];
      if (ch === undefined) {
        break;
      }

      if (this.pendingCarriageReturn) {
        this.pendingCarriageReturn = false;
        if (ch === "\n") {
          continue;
        }
      }

      if (ch === "\r") {
        this.processLine(this.lineBuffer);
        this.lineBuffer = "";
        this.pendingCarriageReturn = true;
      } else if (ch === "\n") {
        this.processLine(this.lineBuffer);
        this.lineBuffer = "";
      } else {
        this.lineBuffer += ch;
      }
    }
  }

  resetBufferForReconnect(): void {
    this.lineBuffer = "";
    this.pendingCarriageReturn = false;
    this.eventName = "";
    this.dataLines = [];
  }

  private processLine(line: string): void {
    if (line.length === 0) {
      this.dispatchEvent();
      return;
    }

    if (line.startsWith(":")) {
      this.callbacks.onComment?.(line.slice(1).trimStart());
      return;
    }

    const colonIndex = line.indexOf(":");
    let field: string;
    let value: string;
    if (colonIndex === -1) {
      field = line;
      value = "";
    } else {
      field = line.slice(0, colonIndex);
      value = line.slice(colonIndex + 1);
      if (value.startsWith(" ")) {
        value = value.slice(1);
      }
    }

    switch (field) {
      case "event":
        this.eventName = value;
        break;
      case "data":
        this.dataLines.push(value);
        break;
      case "id":
        if (!value.includes("\0")) {
          this.lastEventId = value;
        }
        break;
      case "retry":
        if (/^\d+$/.test(value)) {
          this.callbacks.onRetry?.(Number(value));
        }
        break;
      default:
        break;
    }
  }

  private dispatchEvent(): void {
    if (this.dataLines.length === 0) {
      this.eventName = "";
      return;
    }

    const message: SseMessage = {
      id: this.lastEventId,
      event: this.eventName.length > 0 ? this.eventName : "message",
      data: this.dataLines.join("\n"),
    };

    this.eventName = "";
    this.dataLines = [];
    this.callbacks.onMessage(message);
  }
}

function normalizeBaseUrl(baseUrl: string | undefined): string {
  if (!baseUrl) {
    return "";
  }
  return baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl;
}

function tryParseRealtimeEvent(raw: SseMessage): RealtimeEvent | null {
  try {
    const parsed: unknown = JSON.parse(raw.data);
    if (typeof parsed !== "object" || parsed === null) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    if (typeof obj["type"] === "string") {
      return parsed as RealtimeEvent;
    }
    if (
      typeof obj["data"] === "object" &&
      obj["data"] !== null &&
      typeof (obj["data"] as Record<string, unknown>)["type"] === "string"
    ) {
      return obj["data"] as RealtimeEvent;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * WebKit-safe `fetch`-SSE 2.0 client for `GET /api/v2/realtime/stream`.
 *
 * Enforces all Safari/WebKit resilience invariants:
 * 1. Sends `Authorization: Bearer ...` and `Last-Event-ID` via headers (never in URLs).
 * 2. Strict WebKit teardown order: ALWAYS calls `await reader.cancel()` BEFORE `abortController.abort()`.
 * 3. Proactive 9-second hidden teardown with automatic `Last-Event-ID` reconnect on foreground.
 * 4. 35-second heartbeat watchdog with Full-Jitter exponential backoff (respecting `retry:` hints).
 * 5. Halts reconnection on `stream.evicted`.
 */
export class FetchSSEClient {
  private readonly baseUrl: string;
  private readonly topics: readonly RealtimeTopic[];
  private readonly authClient: AuthClient | undefined;
  private readonly getHeadersFn: (() => Record<string, string>) | undefined;
  private readonly getCredentialsModeFn: (() => RequestCredentials) | undefined;
  private readonly fetchImpl: FetchLike;
  private readonly createAbortController: () => AbortController;
  private readonly visibilitySource: VisibilitySource | undefined;
  private readonly hiddenTeardownMs: number;
  private readonly heartbeatWatchdogMs: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly randomFn: () => number;
  private readonly onMessageCb: ((message: SseMessage) => void) | undefined;
  private readonly onEventCb: ((event: RealtimeEvent, raw: SseMessage) => void) | undefined;
  private readonly onCommentCb: ((comment: string) => void) | undefined;
  private readonly onStatusChangeCb: ((status: FetchSseStatus) => void) | undefined;
  private readonly onEvictedCb: ((reason: StreamEvictionReason | string) => void) | undefined;
  private readonly onErrorCb: ((error: unknown) => void) | undefined;

  private status: FetchSseStatus = "idle";
  private lastEventId: string | null;
  private serverRetryHintMs: number | null = null;
  private drainRetryAfterMs: number | null = null;
  private reconnectAttempt = 0;
  private connectionGeneration = 0;
  /** The account that the stream is for; it is not opened again for another one. */
  private userId: string | null = null;

  private activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private activeAbortController: AbortController | null = null;
  private teardownPromise: Promise<void> | null = null;

  private heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
  private hiddenTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private unsubscribeVisibility: (() => void) | null = null;

  constructor(options: FetchSseClientOptions = {}) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    this.topics = options.topics ?? [];
    this.authClient = options.authClient;
    this.getHeadersFn = options.getHeaders;
    this.getCredentialsModeFn = options.getCredentialsMode;
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.createAbortController =
      options.createAbortController ?? (() => new AbortController());
    this.visibilitySource = options.visibilitySource;
    this.hiddenTeardownMs = options.hiddenTeardownMs ?? DEFAULT_HIDDEN_TEARDOWN_MS;
    this.heartbeatWatchdogMs =
      options.heartbeatWatchdogMs ?? DEFAULT_HEARTBEAT_WATCHDOG_MS;
    this.baseBackoffMs = options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;
    this.maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
    this.randomFn = options.random ?? Math.random;
    this.lastEventId = options.initialLastEventId ?? null;
    this.onMessageCb = options.onMessage;
    this.onEventCb = options.onEvent;
    this.onCommentCb = options.onComment;
    this.onStatusChangeCb = options.onStatusChange;
    this.onEvictedCb = options.onEvicted;
    this.onErrorCb = options.onError;
  }

  getStatus(): FetchSseStatus {
    return this.status;
  }

  getLastEventId(): string | null {
    return this.lastEventId;
  }

  /**
   * Starts the SSE stream and attaches visibility monitoring.
   */
  connect(): void {
    if (this.status === "connecting" || this.status === "open") {
      return;
    }

    this.userId = this.authClient?.getPrincipal()?.userId ?? null;
    this.attachVisibilityListener();
    this.reconnectAttempt = 0;

    if (this.visibilitySource?.isHidden === true) {
      this.setStatus("paused_hidden");
      return;
    }

    this.openStream();
  }

  /**
   * Cleanly disconnects the stream, enforcing the WebKit teardown invariant:
   * `await reader.cancel()` is ALWAYS called BEFORE `abortController.abort()`.
   */
  async disconnect(): Promise<void> {
    this.connectionGeneration += 1;
    this.clearAllTimers();
    this.detachVisibilityListener();
    this.setStatus("disconnected");
    await this.teardownActiveStream();
  }

  private buildStreamUrl(): string {
    const base = `${this.baseUrl}${OIDE_API_PREFIX}/realtime/stream`;
    if (this.topics.length === 0) {
      return base;
    }
    const params = new URLSearchParams();
    params.set("topics", this.topics.join(","));
    return `${base}?${params.toString()}`;
  }

  private buildRequestHeaders(): Record<string, string> {
    const headers: Record<string, string> = this.authClient
      ? this.authClient.buildAuthHeaders({ includeCsrf: false })
      : this.getHeadersFn
        ? { ...this.getHeadersFn() }
        : {};

    headers["Accept"] = "text/event-stream";
    headers["Cache-Control"] = "no-cache";
    if (this.lastEventId !== null) {
      headers["Last-Event-ID"] = this.lastEventId;
    }
    return headers;
  }

  private resolveCredentialsMode(): RequestCredentials {
    if (this.authClient !== undefined) {
      return this.authClient.getCredentialsMode();
    }
    if (this.getCredentialsModeFn !== undefined) {
      return this.getCredentialsModeFn();
    }
    return "omit";
  }

  private openStream(): void {
    this.clearReconnectTimer();
    this.connectionGeneration += 1;
    const generation = this.connectionGeneration;
    this.setStatus("connecting");

    const controller = this.createAbortController();
    this.activeAbortController = controller;

    void this.runStreamLoop(generation, controller);
  }

  private async runStreamLoop(
    generation: number,
    controller: AbortController,
  ): Promise<void> {
    try {
      const request = () =>
        this.fetchImpl(this.buildStreamUrl(), {
          method: "GET",
          headers: this.buildRequestHeaders(),
          credentials: this.resolveCredentialsMode(),
          signal: controller.signal,
        });
      const response = await (this.authClient?.send(request, this.userId) ?? request());

      if (generation !== this.connectionGeneration) {
        void response.body?.cancel().catch(() => {});
        return;
      }

      if (!response.ok || response.body === null) {
        throw new Error(`SSE stream failed with HTTP ${response.status}`);
      }

      const reader = response.body.getReader();
      this.activeReader = reader;
      this.reconnectAttempt = 0;
      this.drainRetryAfterMs = null;
      this.setStatus("open");
      this.resetHeartbeatWatchdog(generation);

      const parser = new SseParser(
        {
          onMessage: (message) => {
            if (generation !== this.connectionGeneration) {
              return;
            }
            this.resetHeartbeatWatchdog(generation);
            if (message.id !== null) {
              this.lastEventId = message.id;
            }
            this.handleParsedMessage(generation, message);
          },
          onComment: (comment) => {
            if (generation !== this.connectionGeneration) {
              return;
            }
            this.resetHeartbeatWatchdog(generation);
            this.onCommentCb?.(comment);
          },
          onRetry: (retryMs) => {
            if (generation !== this.connectionGeneration) {
              return;
            }
            this.serverRetryHintMs = retryMs;
          },
        },
        this.lastEventId,
      );

      while (generation === this.connectionGeneration) {
        const result = await reader.read();
        if (generation !== this.connectionGeneration) {
          break;
        }
        if (result.done) {
          break;
        }
        if (result.value !== undefined && result.value.byteLength > 0) {
          this.resetHeartbeatWatchdog(generation);
          parser.feed(result.value);
        }
      }

      if (generation !== this.connectionGeneration) {
        return;
      }

      this.clearHeartbeatTimer();
      await this.teardownActiveStream();

      if (
        generation === this.connectionGeneration &&
        this.status !== "evicted" &&
        this.status !== "disconnected" &&
        this.status !== "paused_hidden"
      ) {
        this.scheduleReconnect(generation);
      }
    } catch (error: unknown) {
      if (generation !== this.connectionGeneration) {
        return;
      }

      this.clearHeartbeatTimer();
      await this.teardownActiveStream();

      if (
        generation === this.connectionGeneration &&
        this.status !== "evicted" &&
        this.status !== "disconnected" &&
        this.status !== "paused_hidden"
      ) {
        this.onErrorCb?.(error);
        this.scheduleReconnect(generation);
      }
    }
  }

  private handleParsedMessage(generation: number, message: SseMessage): void {
    this.onMessageCb?.(message);

    const parsedEvent = tryParseRealtimeEvent(message);
    if (parsedEvent !== null) {
      this.onEventCb?.(parsedEvent, message);

      if (parsedEvent.type === "server.draining") {
        this.drainRetryAfterMs = parsedEvent.retryAfterMs;
      }

      if (parsedEvent.type === "stream.evicted") {
        this.handleEviction(generation, parsedEvent.reason);
        return;
      }
    }

    if (message.event === "stream.evicted") {
      this.handleEviction(generation, "lru_limit");
    }
  }

  private handleEviction(
    generation: number,
    reason: StreamEvictionReason | string,
  ): void {
    if (generation !== this.connectionGeneration) {
      return;
    }
    this.connectionGeneration += 1;
    this.clearAllTimers();
    this.setStatus("evicted");
    this.onEvictedCb?.(reason);
    void this.teardownActiveStream();
  }

  /**
   * WebKit teardown invariant: ALWAYS `await reader.cancel()` strictly BEFORE
   * `abortController.abort()`. Atomically detaches the current reader/controller
   * and combines with any prior in-flight teardown so overlapping reconnects never leak.
   */
  private teardownActiveStream(): Promise<void> {
    const reader = this.activeReader;
    const controller = this.activeAbortController;
    this.activeReader = null;
    this.activeAbortController = null;

    const previous = this.teardownPromise;
    if (reader === null && controller === null) {
      return previous ?? Promise.resolve();
    }

    const teardownCurrent = (async () => {
      if (reader !== null) {
        try {
          await reader.cancel();
        } catch {
          // Ignore stream cancel errors; we must still abort the fetch controller afterward.
        }
      }
      if (controller !== null) {
        controller.abort();
      }
    })();

    const combined =
      previous !== null
        ? Promise.all([previous, teardownCurrent]).then(() => undefined)
        : teardownCurrent;

    this.teardownPromise = combined;
    void combined.finally(() => {
      if (this.teardownPromise === combined) {
        this.teardownPromise = null;
      }
    });
    return combined;
  }

  private resetHeartbeatWatchdog(generation: number): void {
    if (generation !== this.connectionGeneration) {
      return;
    }
    this.clearHeartbeatTimer();
    this.heartbeatTimer = setTimeout(() => {
      if (generation !== this.connectionGeneration) {
        return;
      }
      this.connectionGeneration += 1;
      const nextGeneration = this.connectionGeneration;
      this.clearHeartbeatTimer();
      void this.teardownActiveStream().then(() => {
        if (
          nextGeneration === this.connectionGeneration &&
          this.status !== "disconnected" &&
          this.status !== "evicted" &&
          this.status !== "paused_hidden"
        ) {
          this.scheduleReconnect(nextGeneration);
        }
      });
    }, this.heartbeatWatchdogMs);
  }

  private scheduleReconnect(generation: number): void {
    if (
      this.status === "disconnected" ||
      this.status === "evicted" ||
      this.status === "paused_hidden"
    ) {
      return;
    }

    this.clearReconnectTimer();
    this.setStatus("reconnecting");

    let delayMs: number;
    if (this.drainRetryAfterMs !== null) {
      delayMs = this.drainRetryAfterMs;
      this.drainRetryAfterMs = null;
    } else {
      const base = this.serverRetryHintMs ?? this.baseBackoffMs;
      const ceiling = Math.min(this.maxBackoffMs, base * 2 ** this.reconnectAttempt);
      delayMs = Math.floor(this.randomFn() * ceiling);
    }

    this.reconnectAttempt += 1;

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (
        generation !== this.connectionGeneration ||
        this.status === "disconnected" ||
        this.status === "evicted" ||
        this.status === "paused_hidden"
      ) {
        return;
      }
      this.openStream();
    }, delayMs);
  }

  private attachVisibilityListener(): void {
    if (this.visibilitySource === undefined || this.unsubscribeVisibility !== null) {
      return;
    }

    this.unsubscribeVisibility = this.visibilitySource.subscribe((hidden) => {
      if (this.status === "disconnected" || this.status === "evicted") {
        return;
      }

      if (hidden) {
        this.clearHiddenTimer();
        this.hiddenTimer = setTimeout(() => {
          this.hiddenTimer = null;
          if (
            this.status === "disconnected" ||
            this.status === "evicted" ||
            this.visibilitySource?.isHidden !== true
          ) {
            return;
          }
          this.connectionGeneration += 1;
          this.clearHeartbeatTimer();
          this.clearReconnectTimer();
          this.setStatus("paused_hidden");
          void this.teardownActiveStream();
        }, this.hiddenTeardownMs);
      } else {
        this.clearHiddenTimer();
        if (this.status === "paused_hidden") {
          this.reconnectAttempt = 0;
          this.openStream();
        }
      }
    });
  }

  private detachVisibilityListener(): void {
    if (this.unsubscribeVisibility !== null) {
      this.unsubscribeVisibility();
      this.unsubscribeVisibility = null;
    }
  }

  private clearHeartbeatTimer(): void {
    if (this.heartbeatTimer !== null) {
      clearTimeout(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private clearHiddenTimer(): void {
    if (this.hiddenTimer !== null) {
      clearTimeout(this.hiddenTimer);
      this.hiddenTimer = null;
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private clearAllTimers(): void {
    this.clearHeartbeatTimer();
    this.clearHiddenTimer();
    this.clearReconnectTimer();
  }

  private setStatus(next: FetchSseStatus): void {
    if (this.status !== next) {
      this.status = next;
      this.onStatusChangeCb?.(next);
    }
  }
}
