import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POLL_INTERVAL_MS, startPolling } from "./use-polling.js";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

it("asks again only after the last answer, also after a failure", async () => {
  const answers: PromiseWithResolvers<void>[] = [];
  const stop = startPolling(() => {
    const answer = Promise.withResolvers<void>();
    answers.push(answer);
    return answer.promise;
  });
  await vi.advanceTimersByTimeAsync(20 * POLL_INTERVAL_MS);
  expect(answers).toHaveLength(1);

  answers[0]!.reject(new Error("offline"));
  await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
  expect(answers).toHaveLength(2);

  stop();
  answers[1]!.resolve();
  await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
  expect(answers).toHaveLength(2);
});
