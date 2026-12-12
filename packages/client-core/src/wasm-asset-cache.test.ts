import { describe, expect, it, vi } from "vitest";
import {
  WASM_CACHE_NAME,
  WasmAssetCache,
  type CacheLike,
  type CacheStorageLike,
} from "./wasm-asset-cache.js";

function createFakeCacheStorage(): {
  storage: CacheStorageLike;
  openSpy: ReturnType<typeof vi.fn>;
  deleteSpy: ReturnType<typeof vi.fn>;
  putSpy: ReturnType<typeof vi.fn>;
} {
  const buckets = new Map<string, Map<string, Response>>();
  const putSpy = vi.fn(async (bucket: Map<string, Response>, key: string, res: Response) => {
    bucket.set(key, res);
  });

  const openSpy = vi.fn(async (name: string): Promise<CacheLike> => {
    let bucket = buckets.get(name);
    if (bucket === undefined) {
      bucket = new Map<string, Response>();
      buckets.set(name, bucket);
    }
    const activeBucket = bucket;
    return {
      async match(req) {
        const key = typeof req === "string" ? req : req.toString();
        return activeBucket.get(key)?.clone();
      },
      async put(req, res) {
        const key = typeof req === "string" ? req : req.toString();
        await putSpy(activeBucket, key, res);
      },
    };
  });

  const deleteSpy = vi.fn(async (name: string) => buckets.delete(name));

  return {
    storage: {
      open: openSpy,
      delete: deleteSpy,
    },
    openSpy,
    deleteSpy,
    putSpy,
  };
}

describe("WasmAssetCache", () => {
  it("HARD INVARIANT: sharedDevice=true is strict pass-through and NEVER calls caches.open or caches.delete (0 bytes)", async () => {
    const fakeCaches = createFakeCacheStorage();
    const fetchMock = vi.fn(async () => new Response("wasm-bytes", { status: 200 }));

    const cache = new WasmAssetCache({
      sharedDevice: true,
      cacheStorage: fakeCaches.storage,
      fetch: fetchMock,
    });

    expect(cache.isCachingEnabled).toBe(false);

    const res1 = await cache.fetchAsset("/assets/sqlite.wasm");
    const res2 = await cache.fetchAsset("/assets/sqlite.wasm");

    expect(await res1.text()).toBe("wasm-bytes");
    expect(await res2.text()).toBe("wasm-bytes");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(await cache.purge()).toBe(false);

    // Zero CacheStorage interactions!
    expect(fakeCaches.openSpy).not.toHaveBeenCalled();
    expect(fakeCaches.deleteSpy).not.toHaveBeenCalled();
    expect(fakeCaches.putSpy).not.toHaveBeenCalled();
  });

  it("caches immutable WASM assets in oide-wasm-v1 when sharedDevice=false", async () => {
    const fakeCaches = createFakeCacheStorage();
    const fetchMock = vi.fn(async () => new Response("wasm-binary-v1", { status: 200 }));

    const cache = new WasmAssetCache({
      sharedDevice: false,
      cacheStorage: fakeCaches.storage,
      fetch: fetchMock,
    });

    expect(cache.isCachingEnabled).toBe(true);

    // First call: cache miss -> network fetch -> stored in CacheStorage.
    const res1 = await cache.fetchAsset("/assets/pyodide.wasm");
    expect(await res1.text()).toBe("wasm-binary-v1");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fakeCaches.openSpy).toHaveBeenCalledWith(WASM_CACHE_NAME);

    // Second call: cache hit -> 0 additional network fetches.
    const res2 = await cache.fetchAsset("/assets/pyodide.wasm");
    expect(await res2.text()).toBe("wasm-binary-v1");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Purge deletes the bucket.
    expect(await cache.purge()).toBe(true);
    expect(fakeCaches.deleteSpy).toHaveBeenCalledWith(WASM_CACHE_NAME);
  });
});
