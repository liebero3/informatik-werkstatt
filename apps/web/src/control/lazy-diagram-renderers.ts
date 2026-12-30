import type { ComponentType } from "preact";
import { useCallback, useEffect, useState } from "preact/hooks";
import type { ModuleKind } from "@oide/contracts";
import type { BlocksReadOnlyRendererProps } from "@oide/edu-modules/blocks/renderer";
import type { StruktogrammRendererProps } from "@oide/edu-modules/struktogramm/renderer";

/**
 * Shared Zone-2 lazy loader for strictly read-only classroom/grading renderers
 * (`@oide/edu-modules/struktogramm/renderer` and `@oide/edu-modules/blocks/renderer`).
 *
 * Guarantees:
 * - Neither renderer (nor `blocks.css`) enters the eager `control.html` bundle.
 * - Failed dynamic imports clear their cached promise so teachers can retry cleanly.
 * - Zero VM / editor / `@oide/stage` engine imports on Zone 2.
 */

let cachedStruktogrammRenderer: ComponentType<StruktogrammRendererProps> | null = null;
let struktogrammRendererPromise: Promise<ComponentType<StruktogrammRendererProps>> | null = null;

let cachedBlocksRenderer: ComponentType<BlocksReadOnlyRendererProps> | null = null;
let blocksRendererPromise: Promise<ComponentType<BlocksReadOnlyRendererProps>> | null = null;

const defaultStruktogrammImporter = (): Promise<ComponentType<StruktogrammRendererProps>> =>
  import("@oide/edu-modules/struktogramm/renderer").then((mod) => mod.StruktogrammRenderer);

const defaultBlocksImporter = (): Promise<ComponentType<BlocksReadOnlyRendererProps>> =>
  Promise.all([
    import("@oide/edu-modules/blocks/renderer"),
    import("@oide/edu-modules/blocks/blocks.css"),
  ]).then(([mod]) => mod.BlocksReadOnlyRenderer);

let struktogrammImporter = defaultStruktogrammImporter;
let blocksImporter = defaultBlocksImporter;

export function loadStruktogrammRenderer(): Promise<ComponentType<StruktogrammRendererProps>> {
  if (cachedStruktogrammRenderer !== null) {
    return Promise.resolve(cachedStruktogrammRenderer);
  }
  if (struktogrammRendererPromise === null) {
    struktogrammRendererPromise = struktogrammImporter()
      .then((comp) => {
        cachedStruktogrammRenderer = comp;
        return comp;
      })
      .catch((err: unknown) => {
        struktogrammRendererPromise = null;
        throw err;
      });
  }
  return struktogrammRendererPromise;
}

export function loadBlocksRenderer(): Promise<ComponentType<BlocksReadOnlyRendererProps>> {
  if (cachedBlocksRenderer !== null) {
    return Promise.resolve(cachedBlocksRenderer);
  }
  if (blocksRendererPromise === null) {
    blocksRendererPromise = blocksImporter()
      .then((comp) => {
        cachedBlocksRenderer = comp;
        return comp;
      })
      .catch((err: unknown) => {
        blocksRendererPromise = null;
        throw err;
      });
  }
  return blocksRendererPromise;
}

export function resetZone2RendererCachesForTests(overrides?: {
  readonly blocks?: () => Promise<ComponentType<BlocksReadOnlyRendererProps>>;
  readonly struktogramm?: () => Promise<ComponentType<StruktogrammRendererProps>>;
}): void {
  cachedStruktogrammRenderer = null;
  struktogrammRendererPromise = null;
  cachedBlocksRenderer = null;
  blocksRendererPromise = null;
  struktogrammImporter = overrides?.struktogramm ?? defaultStruktogrammImporter;
  blocksImporter = overrides?.blocks ?? defaultBlocksImporter;
}

export interface LazyRendererState<P> {
  readonly Component: ComponentType<P> | null;
  readonly error: string | null;
  readonly retry: () => void;
}

function useLazyRenderer<P>(
  enabled: boolean,
  getCached: () => ComponentType<P> | null,
  load: () => Promise<ComponentType<P>>,
  errorMessageDe: string,
): LazyRendererState<P> {
  const [Component, setComponent] = useState<ComponentType<P> | null>(() => getCached());
  const [error, setError] = useState<string | null>(null);
  const [retryTick, setRetryTick] = useState<number>(0);

  const retry = useCallback(() => {
    setError(null);
    setRetryTick((tick) => tick + 1);
  }, []);

  useEffect(() => {
    if (!enabled || Component !== null) {
      return;
    }
    const alreadyCached = getCached();
    if (alreadyCached !== null) {
      setComponent(() => alreadyCached);
      return;
    }
    let cancelled = false;
    setError(null);
    void load()
      .then((comp) => {
        if (!cancelled) {
          setComponent(() => comp);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setError(errorMessageDe);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [Component, enabled, errorMessageDe, getCached, load, retryTick]);

  return { Component, error, retry };
}

const getCachedStruktogrammRenderer = () => cachedStruktogrammRenderer;
const getCachedBlocksRenderer = () => cachedBlocksRenderer;

export function useLazyStruktogrammRenderer(
  enabled: boolean,
): LazyRendererState<StruktogrammRendererProps> {
  return useLazyRenderer(
    enabled,
    getCachedStruktogrammRenderer,
    loadStruktogrammRenderer,
    "Struktogramm-Ansicht konnte nicht geladen werden.",
  );
}

export function useLazyBlocksRenderer(
  enabled: boolean,
): LazyRendererState<BlocksReadOnlyRendererProps> {
  return useLazyRenderer(
    enabled,
    getCachedBlocksRenderer,
    loadBlocksRenderer,
    "Block-Ansicht konnte nicht geladen werden.",
  );
}

const OPT_OUT_LINE_RE = /^(?:\/\/|#|--|<!--)\s*nicht\s+zeigen\b/i;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Lightweight, dependency-free defense-in-depth check whether a serialized student file
 * carries a Beamer opt-out directive (`meta.showcaseOptOut === true`, top-level
 * `"showcaseOptOut": true`, or a line-1 `nicht zeigen` comment).
 */
export function hasInlineBeamerOptOut(moduleKind: ModuleKind, content: string): boolean {
  const firstLine = content.split(/\r?\n/, 1)[0]?.trim() ?? "";
  if (OPT_OUT_LINE_RE.test(firstLine)) {
    return true;
  }
  if (
    moduleKind === "blocks" ||
    moduleKind === "automata" ||
    moduleKind === "struktogramm" ||
    moduleKind === "web"
  ) {
    try {
      const parsed = JSON.parse(content) as unknown;
      if (!isPlainRecord(parsed)) {
        return false;
      }
      if (parsed["showcaseOptOut"] === true) {
        return true;
      }
      const meta = parsed["meta"];
      if (isPlainRecord(meta) && meta["showcaseOptOut"] === true) {
        return true;
      }
    } catch {
      return false;
    }
  }
  return false;
}
