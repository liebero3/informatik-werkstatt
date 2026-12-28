import { useCallback, useEffect, useRef, useState } from "preact/hooks";

/** Data and the address it was loaded from. */
export interface Loaded<T> {
  readonly url: string;
  readonly data: T;
}

export interface UseLoadedOptions<T> {
  readonly loaded: Loaded<T> | null;
  readonly setLoaded: (loaded: Loaded<T>) => void;
  readonly apiFetch: (path: string, init?: RequestInit) => Promise<Response>;
  /** Null: there is nothing to load. */
  readonly url: string | null;
  /** Signing in again loads what could not be loaded meanwhile. */
  readonly sessionExpired: boolean;
  /** For example „Prüfungen konnten nicht geladen werden“. */
  readonly failureDe: string;
  readonly onError: (msg: string | null) => void;
}

/**
 * Loads the data of one address. Only the newest request counts, and only while the panel is open
 * and the same session goes on: an earlier one neither shows its data nor its failure.
 */
export function useLoaded<T>({
  loaded,
  setLoaded,
  apiFetch,
  url,
  sessionExpired,
  failureDe,
  onError,
}: UseLoadedOptions<T>) {
  const urlRef = useRef<string | null>(url);
  urlRef.current = url;
  const requestRef = useRef<number>(0);
  const [loading, setLoading] = useState<boolean>(false);

  /** Like `reload`, but leaves the message on screen alone. */
  const refresh = useCallback(async () => {
    const requestedUrl = urlRef.current;
    requestRef.current += 1;
    const requestNo = requestRef.current;
    const isCurrent = () => requestNo === requestRef.current;
    if (requestedUrl === null) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const res = await apiFetch(requestedUrl);
      if (!res.ok) {
        throw new Error(`${failureDe} (HTTP ${res.status})`);
      }
      const data = (await res.json()) as T;
      if (isCurrent()) {
        setLoaded({ url: requestedUrl, data });
      }
    } catch (err: unknown) {
      if (isCurrent()) {
        onError(err instanceof Error ? err.message : failureDe);
      }
    } finally {
      if (isCurrent()) {
        setLoading(false);
      }
    }
  }, [apiFetch, failureDe, onError, setLoaded]);

  const reload = useCallback(async () => {
    if (urlRef.current !== null) {
      onError(null);
    }
    await refresh();
  }, [onError, refresh]);

  useEffect(() => {
    if (sessionExpired) {
      setLoading(false);
    } else {
      void reload();
    }
    return () => {
      requestRef.current += 1;
    };
  }, [reload, sessionExpired, url]);

  // What a closed panel still has to finish loads nothing any more.
  useEffect(
    () => () => {
      urlRef.current = null;
    },
    [],
  );

  return {
    /** Null as long as the data of exactly this address is missing. */
    data: loaded !== null && loaded.url === url ? loaded.data : null,
    loading,
    reload,
    refresh,
  };
}
