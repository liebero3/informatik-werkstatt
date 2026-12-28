/**
 * Tells the parent that the worker is loaded, which starts the run limit (see `watchTimeLimits`).
 * Call it once, before touching any SQL of learners. The empty line does not disturb the JSON result.
 */
export function signalStart(): Promise<void> {
  return new Promise((resolve) => {
    process.stdout.write("\n", () => resolve());
  });
}
