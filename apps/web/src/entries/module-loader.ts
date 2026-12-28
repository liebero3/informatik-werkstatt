import type { ComponentType } from "preact";
import type { ModuleKind } from "@oide/contracts";
import type { CreateStruktogrammModuleOptions } from "@oide/edu-modules/struktogramm";
import type { SqlWorkspaceViewProps } from "@oide/edu-modules/sql";
import type { JavaWorkspaceViewProps } from "@oide/edu-modules/java";
import type { AutomataWorkspaceViewProps } from "@oide/edu-modules/automata";
import type { BlocksWorkspaceViewProps } from "@oide/edu-modules/blocks";
import type { WebWorkspaceViewProps } from "@oide/edu-modules/web";
import type { PythonWorkspaceViewProps } from "@oide/edu-modules/python";
import type { WorkbenchModule } from "@oide/ui";

export interface LoadedJavaWorkshop {
  readonly kind: "java";
  readonly JavaWorkspaceView: ComponentType<JavaWorkspaceViewProps>;
}

export interface LoadedPythonWorkshop {
  readonly kind: "python";
  readonly PythonWorkspaceView: ComponentType<PythonWorkspaceViewProps>;
}

export interface LoadedSqlWorkshop {
  readonly kind: "sql";
  readonly SqlWorkspaceView: ComponentType<SqlWorkspaceViewProps>;
}

export interface LoadedBlocksWorkshop {
  readonly kind: "blocks";
  readonly BlocksWorkspaceView: ComponentType<BlocksWorkspaceViewProps>;
}

export interface LoadedWebWorkshop {
  readonly kind: "web";
  readonly WebWorkspaceView: ComponentType<WebWorkspaceViewProps>;
}

export interface LoadedAutomataWorkshop {
  readonly kind: "automata";
  readonly AutomataWorkspaceView: ComponentType<AutomataWorkspaceViewProps>;
}

export interface LoadedStruktogrammWorkshop {
  readonly kind: "struktogramm";
  readonly createStruktogrammModule: (
    options: CreateStruktogrammModuleOptions,
  ) => WorkbenchModule;
}

export type LoadedWorkshopExports =
  | LoadedJavaWorkshop
  | LoadedPythonWorkshop
  | LoadedSqlWorkshop
  | LoadedBlocksWorkshop
  | LoadedWebWorkshop
  | LoadedAutomataWorkshop
  | LoadedStruktogrammWorkshop;

export type WorkshopImporterMap = {
  readonly [K in ModuleKind]: () => Promise<Extract<LoadedWorkshopExports, { readonly kind: K }>>;
};

export interface WorkshopLoadResult {
  readonly seq: number;
  readonly kind: ModuleKind;
  readonly stale: boolean;
  readonly status: "ready" | "error";
  readonly exports?: LoadedWorkshopExports;
  readonly error?: Error;
  readonly isChunkStale?: boolean;
}

/**
 * Default dynamic `import()` registry for all 7 Zone-1 workshops.
 * Every workshop lives in its own lazy chunk; zero static imports in `ide.tsx`.
 */
export const DEFAULT_WORKSHOP_IMPORTERS: WorkshopImporterMap = {
  java: async () => {
    const mod = await import("@oide/edu-modules/java");
    return { kind: "java", JavaWorkspaceView: mod.JavaWorkspaceView };
  },
  python: async () => {
    const mod = await import("@oide/edu-modules/python");
    return { kind: "python", PythonWorkspaceView: mod.PythonWorkspaceView };
  },
  sql: async () => {
    const mod = await import("@oide/edu-modules/sql");
    return { kind: "sql", SqlWorkspaceView: mod.SqlWorkspaceView };
  },
  blocks: async () => {
    const [mod] = await Promise.all([
      import("@oide/edu-modules/blocks"),
      import("@oide/edu-modules/blocks/blocks.css"),
    ]);
    return { kind: "blocks", BlocksWorkspaceView: mod.BlocksWorkspaceView };
  },
  web: async () => {
    const mod = await import("@oide/edu-modules/web");
    return { kind: "web", WebWorkspaceView: mod.WebWorkspaceView };
  },
  automata: async () => {
    const mod = await import("@oide/edu-modules/automata");
    return { kind: "automata", AutomataWorkspaceView: mod.AutomataWorkspaceView };
  },
  struktogramm: async () => {
    const mod = await import("@oide/edu-modules/struktogramm");
    return { kind: "struktogramm", createStruktogrammModule: mod.createStruktogrammModule };
  },
};

/**
 * Heuristic detector for chunk-hash 404 / rolling-deploy asset drift errors so the UI
 * can show a clear page-reload hint alongside the retry button.
 */
export function isChunkLoad404Error(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  const lower = message.toLowerCase();
  return (
    lower.includes("failed to fetch dynamically imported module") ||
    lower.includes("importing a module script failed") ||
    lower.includes("error loading dynamically imported module") ||
    lower.includes("404") ||
    lower.includes("chunk")
  );
}

export interface WorkshopModuleRegistry {
  /** Returns synchronously cached exports if already resolved, else `null`. */
  getCached(kind: ModuleKind): LoadedWorkshopExports | null;
  /** Loads (or returns in-flight/cached promise for) the requested workshop. */
  load(kind: ModuleKind): Promise<LoadedWorkshopExports>;
  /** Fires a best-effort background prefetch (deduped, swallows errors). */
  prefetch(kind: ModuleKind): void;
  /** Evicts any cached entry for `kind` and starts a fresh load. */
  retry(kind: ModuleKind): Promise<LoadedWorkshopExports>;
  /** Clears the in-memory cache (strictly RAM-only). */
  clear(): void;
  /** Starts a sequence-guarded load; late resolutions are marked `stale: true`. */
  loadLatest(kind: ModuleKind): {
    readonly seq: number;
    readonly promise: Promise<WorkshopLoadResult>;
  };
  /** Returns the current monotonic sequence number. */
  getCurrentSeq(): number;
}

/**
 * Creates an in-memory (0 local browser storage) lazy workshop loader registry
 * with promise deduplication, failure eviction for clean retries, and a monotonic
 * sequence guard against rapid-switch race conditions.
 */
export function createWorkshopModuleRegistry(
  importers: WorkshopImporterMap = DEFAULT_WORKSHOP_IMPORTERS,
): WorkshopModuleRegistry {
  const inFlight = new Map<ModuleKind, Promise<LoadedWorkshopExports>>();
  const resolved = new Map<ModuleKind, LoadedWorkshopExports>();
  let latestSeq = 0;

  const load = (kind: ModuleKind): Promise<LoadedWorkshopExports> => {
    const existing = inFlight.get(kind);
    if (existing !== undefined) {
      return existing;
    }

    const promise = importers[kind]()
      .then((exportsObj) => {
        resolved.set(kind, exportsObj);
        return exportsObj;
      })
      .catch((err: unknown) => {
        // Evict failed promise so subsequent retries genuinely re-fetch the chunk.
        if (inFlight.get(kind) === promise) {
          inFlight.delete(kind);
        }
        resolved.delete(kind);
        throw err instanceof Error ? err : new Error(String(err));
      });

    inFlight.set(kind, promise);
    return promise;
  };

  const prefetch = (kind: ModuleKind): void => {
    if (resolved.has(kind) || inFlight.has(kind)) {
      return;
    }
    void load(kind).catch(() => {
      // Prefetch errors are non-fatal; explicit load() will retry and surface UI feedback.
    });
  };

  const retry = (kind: ModuleKind): Promise<LoadedWorkshopExports> => {
    inFlight.delete(kind);
    resolved.delete(kind);
    return load(kind);
  };

  const clear = (): void => {
    inFlight.clear();
    resolved.clear();
    latestSeq += 1;
  };

  const loadLatest = (
    kind: ModuleKind,
  ): { readonly seq: number; readonly promise: Promise<WorkshopLoadResult> } => {
    const seq = ++latestSeq;
    const promise = load(kind).then(
      (exportsObj): WorkshopLoadResult => ({
        seq,
        kind,
        stale: seq !== latestSeq,
        status: "ready",
        exports: exportsObj,
      }),
      (err: unknown): WorkshopLoadResult => {
        const error = err instanceof Error ? err : new Error(String(err));
        return {
          seq,
          kind,
          stale: seq !== latestSeq,
          status: "error",
          error,
          isChunkStale: isChunkLoad404Error(error),
        };
      },
    );
    return { seq, promise };
  };

  return {
    getCached: (kind) => resolved.get(kind) ?? null,
    load,
    prefetch,
    retry,
    clear,
    loadLatest,
    getCurrentSeq: () => latestSeq,
  };
}

/** Singleton Zone-1 workshop module registry (strictly in RAM, 0 browser storage). */
export const workshopRegistry = createWorkshopModuleRegistry();

/** Prefetches a workshop chunk on hover, focus, or touchstart. */
export function prefetchModule(kind: ModuleKind): void {
  workshopRegistry.prefetch(kind);
}
