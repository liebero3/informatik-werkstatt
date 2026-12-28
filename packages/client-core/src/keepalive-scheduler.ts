import type { NativeDirtyFileSnapshot } from "@oide/contracts";
import type { FetchLike } from "./auth-client.js";

/**
 * Hard 56 KiB payload budget for browser `fetch(..., { keepalive: true })` pagehide bursts
 * (leaves an 8 KiB safety margin below the 64 KiB browser keepalive limit).
 */
export const KEEPALIVE_MAX_BYTES = 57_344 as const;

/**
 * Conservative minimum per-request header/framing overhead counted against the 56 KiB cap.
 */
export const DEFAULT_KEEPALIVE_HEADER_OVERHEAD_BYTES = 512 as const;

/**
 * Priority classes for pagehide flush scheduling:
 * - `"exam_code"` (P1): highest priority
 * - `"practice_code"` (P2): standard code saves
 * - `"gui_state"` (P3): strictly dropped on `pagehide`
 */
export type KeepalivePriority = "exam_code" | "practice_code" | "gui_state";

export interface KeepaliveItem {
  readonly id: string;
  readonly url: string;
  readonly method?: "PUT" | "POST";
  readonly priority: KeepalivePriority;
  readonly body: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly credentials?: RequestCredentials;
  readonly nativeSnapshot?: NativeDirtyFileSnapshot;
}

export type KeepaliveSendFn = (item: KeepaliveItem) => Promise<void> | void;

/**
 * Native bypass hook implemented by `NativeHostAdapter` (`window.oideNative` v1)
 * to offload background saves via iPadOS `beginBackgroundTask` without the 64 KiB browser limit.
 */
export interface KeepaliveNativeBypassAdapter {
  isAvailable(): boolean;
  flushOnPagehide(items: readonly KeepaliveItem[]): Promise<void> | void;
}

export interface KeepaliveFlushResult {
  readonly sent: readonly KeepaliveItem[];
  readonly droppedByBudget: readonly KeepaliveItem[];
  readonly droppedGuiState: readonly KeepaliveItem[];
  readonly bytesUsed: number;
  readonly usedNativeBypass: boolean;
}

export interface KeepaliveBudgetSchedulerOptions {
  readonly maxBytes?: number;
  readonly headerOverheadBytes?: number;
  readonly sendKeepalive?: KeepaliveSendFn;
  readonly nativeAdapter?: KeepaliveNativeBypassAdapter;
  readonly fetch?: FetchLike;
}

const utf8Encoder = new TextEncoder();

function priorityRank(priority: KeepalivePriority): number {
  switch (priority) {
    case "exam_code":
      return 1;
    case "practice_code":
      return 2;
    case "gui_state":
      return 3;
  }
}

function measureHeaderBytes(item: KeepaliveItem): number {
  let bytes = utf8Encoder.encode(item.url).byteLength;
  if (item.headers !== undefined) {
    for (const [key, value] of Object.entries(item.headers)) {
      bytes += utf8Encoder.encode(`${key}: ${value}\r\n`).byteLength;
    }
  }
  return bytes;
}

/**
 * Enforces the 56 KiB browser keepalive payload budget on `pagehide`:
 * - Strictly drops all `"gui_state"` items.
 * - Prioritizes `"exam_code"` (P1) before `"practice_code"` (P2).
 * - Automatically bypasses the 56 KiB cap when running inside the native iPadOS shell.
 */
export class KeepaliveBudgetScheduler {
  readonly maxBytes: number;
  readonly headerOverheadBytes: number;
  private readonly sendKeepaliveFn: KeepaliveSendFn;
  private readonly nativeAdapter: KeepaliveNativeBypassAdapter | undefined;

  constructor(options: KeepaliveBudgetSchedulerOptions = {}) {
    this.maxBytes = options.maxBytes ?? KEEPALIVE_MAX_BYTES;
    this.headerOverheadBytes =
      options.headerOverheadBytes ?? DEFAULT_KEEPALIVE_HEADER_OVERHEAD_BYTES;
    this.nativeAdapter = options.nativeAdapter;

    if (options.sendKeepalive !== undefined) {
      this.sendKeepaliveFn = options.sendKeepalive;
    } else {
      const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
      this.sendKeepaliveFn = async (item: KeepaliveItem) => {
        const init: RequestInit = {
          method: item.method ?? "PUT",
          body: item.body,
          keepalive: true,
        };
        if (item.headers !== undefined) {
          init.headers = { ...item.headers };
        }
        if (item.credentials !== undefined) {
          init.credentials = item.credentials;
        }
        await fetchImpl(item.url, init);
      };
    }
  }

  /**
   * Computes the conservative UTF-8 byte cost (serialized body + header overhead) for one item.
   */
  estimateItemBytes(item: KeepaliveItem): number {
    const bodyBytes = utf8Encoder.encode(item.body).byteLength;
    const headerBytes = Math.max(this.headerOverheadBytes, measureHeaderBytes(item));
    return bodyBytes + headerBytes;
  }

  /**
   * Decides what a `pagehide` flush burst would send, without sending anything:
   * 1. Drops every `"gui_state"` item unconditionally.
   * 2. Sorts `"exam_code"` before `"practice_code"` (preserving relative order within each class).
   * 3. Uses native bypass when `nativeAdapter.isAvailable()` is true (no 56 KiB cap).
   * 4. Otherwise packs requests within `maxBytes` (default 56 KiB).
   */
  planPagehide(items: readonly KeepaliveItem[]): KeepaliveFlushResult {
    const droppedGuiState: KeepaliveItem[] = [];
    const eligible: KeepaliveItem[] = [];

    for (const item of items) {
      if (item.priority === "gui_state") {
        droppedGuiState.push(item);
      } else {
        eligible.push(item);
      }
    }

    eligible.sort((a, b) => priorityRank(a.priority) - priorityRank(b.priority));

    const usedNativeBypass = this.nativeAdapter?.isAvailable() === true;
    const sent: KeepaliveItem[] = [];
    const droppedByBudget: KeepaliveItem[] = [];
    let bytesUsed = 0;
    for (const item of eligible) {
      const cost = this.estimateItemBytes(item);
      if (usedNativeBypass || bytesUsed + cost <= this.maxBytes) {
        bytesUsed += cost;
        sent.push(item);
      } else {
        droppedByBudget.push(item);
      }
    }

    return { sent, droppedByBudget, droppedGuiState, bytesUsed, usedNativeBypass };
  }

  /**
   * Executes a `pagehide` flush burst as decided by `planPagehide`, through the native
   * bridge or via `sendKeepalive`.
   */
  async flushPagehide(items: readonly KeepaliveItem[]): Promise<KeepaliveFlushResult> {
    const plan = this.planPagehide(items);

    if (plan.usedNativeBypass) {
      if (plan.sent.length > 0) {
        await this.nativeAdapter?.flushOnPagehide(plan.sent);
      }
      return plan;
    }

    // Kick off ALL within-budget keepalive requests synchronously inside the pagehide turn.
    const dispatches: Promise<void>[] = [];
    for (const item of plan.sent) {
      try {
        const maybePromise = this.sendKeepaliveFn(item);
        if (maybePromise !== undefined) {
          dispatches.push(Promise.resolve(maybePromise));
        }
      } catch {
        // Never let a single synchronous send error block remaining pagehide requests.
      }
    }

    if (dispatches.length > 0) {
      await Promise.allSettled(dispatches);
    }

    return plan;
  }
}
