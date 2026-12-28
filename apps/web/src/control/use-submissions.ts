import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import type { LoadedSubmissions } from "./grading-drafts.js";
import { buildSubmissionsUrl } from "./speedgrader-helpers.js";
import type { SubmissionItem } from "./SpeedGraderPanel.js";

const NO_SUBMISSIONS: readonly SubmissionItem[] = [];

export interface SubmissionsFilter {
  readonly courseId: string;
  /** Empty: all submissions of the course, exam work included. */
  readonly assignmentId: string;
  readonly blind: boolean;
  /** Signing in again loads what could not be loaded meanwhile. */
  readonly sessionExpired: boolean;
}

/**
 * Loads the submissions that match the filter. Only a list that was asked for with exactly this
 * filter is returned: a late answer must not show another assignment, or names while grading blind.
 */
export function useSubmissions(
  {
    loaded,
    setLoaded,
  }: {
    readonly loaded: LoadedSubmissions | null;
    readonly setLoaded: (loaded: LoadedSubmissions) => void;
  },
  apiFetch: (path: string, init?: RequestInit) => Promise<Response>,
  { courseId, assignmentId, blind, sessionExpired }: SubmissionsFilter,
  onError: (msg: string | null) => void,
) {
  const url = courseId.length > 0 ? buildSubmissionsUrl(courseId, assignmentId, blind) : null;
  const urlRef = useRef<string | null>(url);
  urlRef.current = url;
  const requestRef = useRef<number>(0);
  const [loading, setLoading] = useState<boolean>(false);

  const reload = useCallback(async () => {
    const requestedUrl = urlRef.current;
    requestRef.current += 1;
    const requestNo = requestRef.current;
    const isCurrent = () => requestNo === requestRef.current;
    if (requestedUrl === null) {
      setLoading(false);
      return;
    }
    setLoading(true);
    onError(null);
    try {
      const res = await apiFetch(requestedUrl);
      if (!res.ok) {
        throw new Error(`Abgaben konnten nicht geladen werden (HTTP ${res.status})`);
      }
      const list = (await res.json()) as SubmissionItem[];
      if (isCurrent()) {
        setLoaded({ url: requestedUrl, list });
      }
    } catch (err: unknown) {
      if (isCurrent()) {
        onError(err instanceof Error ? err.message : "Fehler beim Laden der Abgaben");
      }
    } finally {
      if (isCurrent()) {
        setLoading(false);
      }
    }
  }, [apiFetch, onError, setLoaded]);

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

  const isLoaded = loaded !== null && loaded.url === url;
  return {
    isLoaded,
    submissions: isLoaded ? loaded.list : NO_SUBMISSIONS,
    /** Nothing was handed in, as opposed to: not loaded. */
    isEmpty: url === null || (isLoaded && loaded.list.length === 0),
    loading,
    reload,
  };
}
