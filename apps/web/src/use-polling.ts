import { useEffect } from "preact/hooks";

export const POLL_INTERVAL_MS = 5_000;
/** On a bad connection an answer may take minutes. The next request does not wait for it. */
const MAX_WAIT_MS = 10_000;

/** While `isActive`, repeats `task`, each time 5 seconds after the last answer. */
export function usePolling(task: () => Promise<void>, isActive: boolean): void {
  useEffect(() => {
    if (!isActive) {
      return;
    }
    let timer: ReturnType<typeof setTimeout>;
    let isStopped = false;
    const scheduleNext = (delayMs: number) => {
      clearTimeout(timer);
      if (!isStopped) {
        timer = setTimeout(run, delayMs);
      }
    };
    let runNo = 0;
    const run = () => {
      runNo += 1;
      const thisRun = runNo;
      scheduleNext(MAX_WAIT_MS);
      const finish = () => {
        if (thisRun === runNo) {
          scheduleNext(POLL_INTERVAL_MS);
        }
      };
      task().then(finish, finish);
    };
    scheduleNext(POLL_INTERVAL_MS);
    return () => {
      isStopped = true;
      clearTimeout(timer);
    };
  }, [isActive, task]);
}
