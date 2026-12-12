import { describe, expect, it, vi } from "vitest";
import {
  createWorkshopModuleRegistry,
  isChunkLoad404Error,
  type LoadedWorkshopExports,
  type WorkshopImporterMap,
} from "./module-loader.js";

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeFakeImporters(
  overrides: Partial<WorkshopImporterMap> = {},
): WorkshopImporterMap {
  const noopComponent = () => null;
  const base: WorkshopImporterMap = {
    java: vi.fn(async () => ({ kind: "java" as const, JavaWorkspaceView: noopComponent })),
    python: vi.fn(async () => ({ kind: "python" as const, PythonWorkspaceView: noopComponent })),
    sql: vi.fn(async () => ({ kind: "sql" as const, SqlWorkspaceView: noopComponent })),
    blocks: vi.fn(async () => ({ kind: "blocks" as const, BlocksWorkspaceView: noopComponent })),
    web: vi.fn(async () => ({ kind: "web" as const, WebWorkspaceView: noopComponent })),
    automata: vi.fn(async () => ({ kind: "automata" as const, AutomataWorkspaceView: noopComponent })),
    struktogramm: vi.fn(async () => ({
      kind: "struktogramm" as const,
      createStruktogrammModule: () => ({
        id: "struktogramm",
        kind: "struktogramm" as const,
        title: "Struktogramm",
        PrimaryView: noopComponent,
        InspectorTabs: [],
      }),
    })),
  };
  return { ...base, ...overrides };
}

describe("workshop module-loader", () => {
  it("caches resolved workshops in RAM so repeated loads hit the cache", async () => {
    const importers = makeFakeImporters();
    const registry = createWorkshopModuleRegistry(importers);

    expect(registry.getCached("java")).toBeNull();
    const first = await registry.load("java");
    const second = await registry.load("java");

    expect(first).toBe(second);
    expect(registry.getCached("java")).toBe(first);
    expect(importers.java).toHaveBeenCalledTimes(1);
  });

  it("deduplicates concurrent loads and prefetches for the same workshop", async () => {
    const deferred = createDeferred<Extract<LoadedWorkshopExports, { readonly kind: "sql" }>>();
    const sqlSpy = vi.fn(() => deferred.promise);
    const importers = makeFakeImporters({ sql: sqlSpy });
    const registry = createWorkshopModuleRegistry(importers);

    registry.prefetch("sql");
    const p1 = registry.load("sql");
    const p2 = registry.load("sql");

    expect(p1).toBe(p2);
    expect(sqlSpy).toHaveBeenCalledTimes(1);

    const payload = { kind: "sql" as const, SqlWorkspaceView: () => null };
    deferred.resolve(payload);

    await expect(p1).resolves.toBe(payload);
    await expect(p2).resolves.toBe(payload);
  });

  it("drops stale rapid-switch resolutions using the monotonic sequence guard", async () => {
    const slowJava = createDeferred<Extract<LoadedWorkshopExports, { readonly kind: "java" }>>();
    const fastBlocks = createDeferred<Extract<LoadedWorkshopExports, { readonly kind: "blocks" }>>();
    const importers = makeFakeImporters({
      java: () => slowJava.promise,
      blocks: () => fastBlocks.promise,
    });
    const registry = createWorkshopModuleRegistry(importers);

    const req1 = registry.loadLatest("java");
    const req2 = registry.loadLatest("blocks");
    expect(req2.seq).toBeGreaterThan(req1.seq);

    fastBlocks.resolve({ kind: "blocks", BlocksWorkspaceView: () => null });
    const res2 = await req2.promise;
    expect(res2.status).toBe("ready");
    expect(res2.stale).toBe(false);
    expect(res2.kind).toBe("blocks");

    slowJava.resolve({ kind: "java", JavaWorkspaceView: () => null });
    const res1 = await req1.promise;
    expect(res1.status).toBe("ready");
    expect(res1.stale).toBe(true);
    expect(res1.kind).toBe("java");
  });

  it("evicts failed promises from cache and succeeds on retry", async () => {
    let attempts = 0;
    const pythonSpy = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error("Failed to fetch dynamically imported module: /assets/python-abc.js");
      }
      return { kind: "python" as const, PythonWorkspaceView: () => null };
    });
    const importers = makeFakeImporters({ python: pythonSpy });
    const registry = createWorkshopModuleRegistry(importers);

    const first = await registry.loadLatest("python").promise;
    expect(first.status).toBe("error");
    expect(first.stale).toBe(false);
    expect(first.isChunkStale).toBe(true);
    expect(registry.getCached("python")).toBeNull();

    const retried = await registry.retry("python");
    expect(retried.kind).toBe("python");
    expect(pythonSpy).toHaveBeenCalledTimes(2);
    expect(registry.getCached("python")).toBe(retried);
  });

  it("detects chunk-hash 404 / rolling deploy fetch errors", () => {
    expect(
      isChunkLoad404Error(new TypeError("Failed to fetch dynamically imported module")),
    ).toBe(true);
    expect(
      isChunkLoad404Error(new Error("Importing a module script failed.")),
    ).toBe(true);
    expect(isChunkLoad404Error(new Error("HTTP 404 Not Found"))).toBe(true);
    expect(isChunkLoad404Error(new Error("SyntaxError: unexpected token"))).toBe(false);
  });
});
