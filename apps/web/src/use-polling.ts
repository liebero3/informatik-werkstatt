import { useEffect } from "preact/hooks";

export const POLL_INTERVAL_MS = 5_000;
/** For every request of a repeated task: one that hangs would end the repetition. */
export const POLL_REQUEST_TIMEOUT_MS = 10_000;

/** Repeats `task`, each time 5 seconds after the last answer, until the returned function is called. */
export function startPolling(task: () => Promise<void>): () => void {
  let timer: ReturnType<typeof setTimeout>;
  let isStopped = false;
  const scheduleNext = () => {
    if (!isStopped) {
      timer = setTimeout(() => void task().then(scheduleNext, scheduleNext), POLL_INTERVAL_MS);
    }
  };
  scheduleNext();
  return () => {
    isStopped = true;
    clearTimeout(timer);
  };
}

/** Repeats `task` while `isActive`. */
export function usePolling(task: () => Promise<void>, isActive: boolean): void {
  useEffect(() => (isActive ? startPolling(task) : undefined), [isActive, task]);
}
