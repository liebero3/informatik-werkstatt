import type { ServerResponse } from "node:http";
import type { RealtimeEnvelope, RealtimeEvent } from "@oide/contracts";

export const MAX_STREAMS_PER_USER = 8;
export const RINGBUFFER_TTL_MS = 30 * 60 * 1000;
const MAX_EVENTS_PER_TOPIC = 2_000;
const DEFAULT_HEARTBEAT_MS = 15_000;

interface BufferedEvent {
  readonly seq: number;
  readonly createdAtMs: number;
  readonly envelope: RealtimeEnvelope;
}

type StreamClosedListener = (ownerKey: string, topics: ReadonlySet<string>) => void;

interface ActiveStream {
  readonly id: number;
  readonly ownerKey: string;
  readonly topics: ReadonlySet<string>;
  readonly res: ServerResponse;
  readonly heartbeatTimer: ReturnType<typeof setInterval>;
  closed: boolean;
}

export interface SubscribeStreamOptions {
  readonly ownerKey: string;
  readonly topics: readonly string[];
  readonly res: ServerResponse;
  readonly lastEventId?: string | null;
  readonly extraHeaders?: Readonly<Record<string, string>>;
  readonly beamerCourseId?: number;
}

export interface RealtimeBrokerOptions {
  readonly heartbeatIntervalMs?: number;
  readonly ringbufferTtlMs?: number;
  readonly maxStreamsPerUser?: number;
}

function formatSseFrame(envelope: RealtimeEnvelope): string {
  return `id: ${envelope.id}\nevent: ${envelope.event}\ndata: ${JSON.stringify(envelope)}\n\n`;
}

function parseSeqFromEventId(lastEventId: string | null | undefined): number | null {
  if (lastEventId === undefined || lastEventId === null) {
    return null;
  }
  const trimmed = lastEventId.trim();
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

/**
 * In-memory `fetch`-SSE 2.0 RealtimeBroker:
 * - Per-topic 30-minute ringbuffer for `Last-Event-ID` replay.
 * - Per-user LRU limit (`MAX_STREAMS_PER_USER = 8`) with `stream.evicted` event.
 * - 15-second heartbeat (`: hb\n\n`) and graceful `drainAll()` (`server.draining` + `retry: 3000`).
 */
export class RealtimeBroker {
  private readonly heartbeatIntervalMs: number;
  private readonly ringbufferTtlMs: number;
  private readonly maxStreamsPerUser: number;

  private nextEventSeq = 0;
  private nextStreamId = 0;
  private draining = false;

  private readonly streamsById = new Map<number, ActiveStream>();
  private readonly streamsByOwner = new Map<string, ActiveStream[]>();
  private readonly streamsByTopic = new Map<string, Set<ActiveStream>>();
  private readonly topicBuffers = new Map<string, BufferedEvent[]>();
  private readonly beamerTopicCourses = new Map<string, number>();
  private streamClosedListener: StreamClosedListener | null = null;

  constructor(options?: RealtimeBrokerOptions) {
    this.heartbeatIntervalMs =
      options?.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_MS;
    this.ringbufferTtlMs = options?.ringbufferTtlMs ?? RINGBUFFER_TTL_MS;
    this.maxStreamsPerUser =
      options?.maxStreamsPerUser ?? MAX_STREAMS_PER_USER;
  }

  isDraining(): boolean {
    return this.draining;
  }

  getActiveStreamCount(): number {
    return this.streamsById.size;
  }

  getOwnerStreamCount(ownerKey: string): number {
    return this.streamsByOwner.get(ownerKey)?.length ?? 0;
  }

  registerBeamerTopicForCourse(topic: string, courseId: number): void {
    this.beamerTopicCourses.set(topic, courseId);
  }

  /**
   * Publishes a domain event to a topic, stores it in the 30-minute ringbuffer,
   * and fans out SSE frames to all subscribed open streams.
   */
  publish(topic: string, event: RealtimeEvent): RealtimeEnvelope {
    const seq = ++this.nextEventSeq;
    const nowMs = Date.now();
    const envelope: RealtimeEnvelope = {
      id: String(seq),
      event: event.type,
      ts: new Date(nowMs).toISOString(),
      data: event,
    };

    this.appendToRingbuffer(topic, { seq, createdAtMs: nowMs, envelope });

    const subscribers = this.streamsByTopic.get(topic);
    if (subscribers !== undefined && subscribers.size > 0) {
      const frame = formatSseFrame(envelope);
      for (const stream of [...subscribers]) {
        this.writeToStream(stream, frame);
      }
    }

    return envelope;
  }

  /** True while at least one stream (of this owner) is open for this topic. */
  hasSubscribers(topic: string, ownerKey?: string): boolean {
    const streams = [...(this.streamsByTopic.get(topic) ?? [])];
    return streams.some((stream) => ownerKey === undefined || stream.ownerKey === ownerKey);
  }

  /** `listener` hears about every closed stream, except when the server shuts down. */
  onStreamClosed(listener: StreamClosedListener): void {
    this.streamClosedListener = listener;
  }

  /**
   * Publishes an event to every active `beamer:*` topic associated with `courseId`.
   */
  publishToCourseBeamers(courseId: number, event: RealtimeEvent): void {
    for (const [topic, mappedCourseId] of this.beamerTopicCourses.entries()) {
      if (mappedCourseId === courseId) {
        this.publish(topic, event);
      }
    }
  }

  /**
   * Opens an SSE stream, applies Safari/Caddy mandatory headers, enforces the
   * per-user LRU stream cap, replays missed ringbuffer events if `lastEventId`
   * is present, and starts the periodic heartbeat.
   */
  subscribe(options: SubscribeStreamOptions): {
    readonly streamId: number;
    readonly close: () => void;
  } {
    if (this.draining) {
      throw new Error("RealtimeBroker is draining and not accepting new streams.");
    }

    const { ownerKey, res, lastEventId, extraHeaders, beamerCourseId } = options;
    const uniqueTopics = new Set(options.topics);

    // Enforce LRU limit: evict oldest stream(s) before adding the new one.
    const ownerStreams = this.streamsByOwner.get(ownerKey) ?? [];
    while (ownerStreams.length >= this.maxStreamsPerUser) {
      const oldest = ownerStreams[0];
      if (oldest === undefined) {
        break;
      }
      this.evictStream(oldest, "lru_limit");
    }

    // Mandatory Safari / Caddy fetch-SSE 2.0 headers.
    const headers: Record<string, string> = {
      ...(extraHeaders ?? {}),
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
      "Content-Encoding": "identity",
      Connection: "keep-alive",
    };

    res.writeHead(200, headers);
    res.flushHeaders?.();

    // Send initial SSE comment to ensure proxies & fetch readers receive headers immediately.
    res.write(": connected\n\n");

    const streamId = ++this.nextStreamId;
    const heartbeatTimer = setInterval(() => {
      this.writeToStream(stream, ": hb\n\n");
    }, this.heartbeatIntervalMs);
    heartbeatTimer.unref?.();

    const stream: ActiveStream = {
      id: streamId,
      ownerKey,
      topics: uniqueTopics,
      res,
      heartbeatTimer,
      closed: false,
    };

    this.streamsById.set(streamId, stream);
    ownerStreams.push(stream);
    this.streamsByOwner.set(ownerKey, ownerStreams);

    for (const topic of uniqueTopics) {
      let set = this.streamsByTopic.get(topic);
      if (set === undefined) {
        set = new Set<ActiveStream>();
        this.streamsByTopic.set(topic, set);
      }
      set.add(stream);

      if (beamerCourseId !== undefined && topic.startsWith("beamer:")) {
        this.beamerTopicCourses.set(topic, beamerCourseId);
      }
    }

    res.on("close", () => {
      this.removeStream(stream);
    });
    res.on("error", () => {
      this.removeStream(stream);
    });

    // Replay missed events from the 30-minute ringbuffer if Last-Event-ID was supplied.
    const lastSeq = parseSeqFromEventId(lastEventId);
    if (lastSeq !== null) {
      this.replayMissedEvents(stream, lastSeq);
    }

    return {
      streamId,
      close: () => this.closeStream(stream),
    };
  }

  /**
   * Immediately evicts all active SSE streams owned by `ownerKey` that are
   * subscribed to any topic starting with `topicPrefix` (e.g. `workspace:`).
   */
  evictOwnerTopicStreams(
    ownerKey: string,
    topicPrefix: string,
    reason: "lru_limit" | "session_revoked" | "server_shutdown" = "session_revoked",
  ): number {
    const ownerStreams = this.streamsByOwner.get(ownerKey);
    if (ownerStreams === undefined || ownerStreams.length === 0) {
      return 0;
    }
    let evicted = 0;
    for (const stream of [...ownerStreams]) {
      let matches = false;
      for (const topic of stream.topics) {
        if (topic.startsWith(topicPrefix)) {
          matches = true;
          break;
        }
      }
      if (matches) {
        this.evictStream(stream, reason);
        evicted += 1;
      }
    }
    return evicted;
  }

  /**
   * Graceful shutdown Phase 2: broadcasts `server.draining` + `retry: 3000`
   * to every open stream and closes them cleanly.
   */
  drainAll(retryAfterMs = 3_000): void {
    this.draining = true;
    const seq = ++this.nextEventSeq;
    const envelope: RealtimeEnvelope = {
      id: String(seq),
      event: "server.draining",
      ts: new Date().toISOString(),
      data: {
        type: "server.draining",
        retryAfterMs,
        reason: "server_shutdown",
      },
    };
    const frame = `retry: ${retryAfterMs}\n${formatSseFrame(envelope)}`;

    for (const stream of [...this.streamsById.values()]) {
      this.writeToStream(stream, frame);
      this.closeStream(stream);
    }
  }

  private appendToRingbuffer(topic: string, entry: BufferedEvent): void {
    let buffer = this.topicBuffers.get(topic);
    if (buffer === undefined) {
      buffer = [];
      this.topicBuffers.set(topic, buffer);
    }
    buffer.push(entry);

    const cutoffMs = entry.createdAtMs - this.ringbufferTtlMs;
    while (
      buffer.length > 0 &&
      (buffer.length > MAX_EVENTS_PER_TOPIC || buffer[0]!.createdAtMs < cutoffMs)
    ) {
      buffer.shift();
    }
  }

  private replayMissedEvents(stream: ActiveStream, lastSeq: number): void {
    const cutoffMs = Date.now() - this.ringbufferTtlMs;
    const missedBySeq = new Map<number, BufferedEvent>();

    for (const topic of stream.topics) {
      const buffer = this.topicBuffers.get(topic);
      if (buffer === undefined) {
        continue;
      }
      for (const entry of buffer) {
        if (entry.createdAtMs >= cutoffMs && entry.seq > lastSeq) {
          missedBySeq.set(entry.seq, entry);
        }
      }
    }

    const sorted = [...missedBySeq.values()].sort((a, b) => a.seq - b.seq);
    for (const entry of sorted) {
      this.writeToStream(stream, formatSseFrame(entry.envelope));
    }
  }

  private evictStream(
    stream: ActiveStream,
    reason: "lru_limit" | "session_revoked" | "server_shutdown",
  ): void {
    const seq = ++this.nextEventSeq;
    const envelope: RealtimeEnvelope = {
      id: String(seq),
      event: "stream.evicted",
      ts: new Date().toISOString(),
      data: {
        type: "stream.evicted",
        reason,
      },
    };
    this.writeToStream(stream, formatSseFrame(envelope));
    this.closeStream(stream);
  }

  private writeToStream(stream: ActiveStream, chunk: string): void {
    if (stream.closed || stream.res.destroyed || stream.res.writableEnded) {
      this.removeStream(stream);
      return;
    }
    try {
      stream.res.write(chunk);
    } catch {
      this.removeStream(stream);
    }
  }

  private closeStream(stream: ActiveStream): void {
    this.removeStream(stream);
    if (!stream.res.destroyed && !stream.res.writableEnded) {
      try {
        stream.res.end();
      } catch {
        // Ignore already-closed sockets.
      }
    }
  }

  private removeStream(stream: ActiveStream): void {
    if (stream.closed) {
      return;
    }
    stream.closed = true;
    clearInterval(stream.heartbeatTimer);
    this.streamsById.delete(stream.id);

    const ownerStreams = this.streamsByOwner.get(stream.ownerKey);
    if (ownerStreams !== undefined) {
      const idx = ownerStreams.indexOf(stream);
      if (idx >= 0) {
        ownerStreams.splice(idx, 1);
      }
      if (ownerStreams.length === 0) {
        this.streamsByOwner.delete(stream.ownerKey);
      }
    }

    for (const topic of stream.topics) {
      const set = this.streamsByTopic.get(topic);
      if (set !== undefined) {
        set.delete(stream);
        if (set.size === 0) {
          this.streamsByTopic.delete(topic);
        }
      }
    }
    if (!this.draining) {
      this.streamClosedListener?.(stream.ownerKey, stream.topics);
    }
  }
}
