import type { FetchLike } from "./auth-client.js";

/**
 * Default Cache Storage bucket name for immutable WASM runtime assets on 1:1 devices.
 */
export const WASM_CACHE_NAME = "oide-wasm-v1" as const;

/**
 * Minimal structural interfaces matching the standard Web Cache Storage API
 * without pulling DOM lib types into `@oide/client-core`.
 */
export interface CacheLike {
  match(request: string | URL | Request): Promise<Response | undefined>;
  put(request: string | URL | Request, response: Response): Promise<void>;
}

export interface CacheStorageLike {
  open(cacheName: string): Promise<CacheLike>;
  delete(cacheName: string): Promise<boolean>;
}

export interface WasmAssetCacheOptions {
  readonly sharedDevice: boolean;
  readonly cacheStorage?: CacheStorageLike | null;
  readonly fetch?: FetchLike;
  readonly cacheName?: string;
}

/**
 * Policy-enforced WASM asset cache using the direct Cache Storage API (zero Service Workers).
 *
 * Security invariant:
 * - When `sharedDevice === true`: strict Pass-Through (`fetch` directly, NEVER calls
 *   `CacheStorage.open` or `CacheStorage.delete` -> 0 bytes in `CacheStorage`).
 * - When `sharedDevice === false`: caches immutable WASM assets in `oide-wasm-v1`.
 */
export class WasmAssetCache {
  private readonly sharedDevice: boolean;
  private readonly cacheStorage: CacheStorageLike | null;
  private readonly fetchImpl: FetchLike;
  readonly cacheName: string;

  constructor(options: WasmAssetCacheOptions) {
    this.sharedDevice = options.sharedDevice;
    this.cacheStorage = options.sharedDevice ? null : (options.cacheStorage ?? null);
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.cacheName = options.cacheName ?? WASM_CACHE_NAME;
  }

  /**
   * True only on non-shared devices with an available `CacheStorage` implementation.
   */
  get isCachingEnabled(): boolean {
    return !this.sharedDevice && this.cacheStorage !== null;
  }

  /**
   * Fetches a WASM asset URL.
   * On shared devices, strictly bypasses `CacheStorage` and delegates directly to `fetch`.
   */
  async fetchAsset(url: string, init?: RequestInit): Promise<Response> {
    if (this.sharedDevice || this.cacheStorage === null) {
      return this.fetchImpl(url, init);
    }

    let cache: CacheLike | null = null;
    try {
      cache = await this.cacheStorage.open(this.cacheName);
      const cached = await cache.match(url);
      if (cached !== undefined) {
        return cached;
      }
    } catch {
      // Gracefully degrade to direct network fetch if CacheStorage is unavailable (e.g. private mode).
      return this.fetchImpl(url, init);
    }

    const response = await this.fetchImpl(url, init);
    if (response.ok && cache !== null) {
      try {
        await cache.put(url, response.clone());
      } catch {
        // Ignore quota or transient CacheStorage write errors; return network response.
      }
    }
    return response;
  }

  /**
   * Purges the WASM asset cache bucket. No-op (never touches `CacheStorage`) when `sharedDevice === true`.
   */
  async purge(): Promise<boolean> {
    if (this.sharedDevice || this.cacheStorage === null) {
      return false;
    }
    return this.cacheStorage.delete(this.cacheName);
  }
}
