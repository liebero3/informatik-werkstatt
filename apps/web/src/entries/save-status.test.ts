import {
  AuthClient,
  KeepaliveBudgetScheduler,
  MemoryOnlyDirtyJournal,
  SaveEngine,
} from "@oide/client-core";
import type { FileSaveOutcome } from "@oide/contracts";
import { expect, it, vi } from "vitest";
import { readSaveState, type SaveIndicatorState } from "./save-status.js";

const workspace = { id: "ws", frozen: false };

/** Saves one file per answer; a number is the status of a failed request. */
async function saveFiles(answers: readonly (FileSaveOutcome | number)[]): Promise<SaveEngine> {
  const engine = new SaveEngine({
    sharedDevice: false,
    authClient: new AuthClient(),
    dirtyJournal: new MemoryOnlyDirtyJournal(),
    keepaliveScheduler: new KeepaliveBudgetScheduler(),
    fetch: vi.fn(async (url: RequestInfo | URL) => {
      const answer = answers[Number(String(url).split("/").pop())]!;
      return typeof answer === "number"
        ? new Response("", { status: answer })
        : new Response(
            JSON.stringify({
              outcome: answer,
              version: 2,
              contentSha256: "a".repeat(64),
              showcaseOptOut: false,
            }),
            { status: answer === "saved" ? 200 : answer === "conflict" ? 409 : 423 },
          );
    }),
  });
  answers.forEach((_, index) => engine.markDirty("ws", String(index), "text"));
  await engine.flushAll("ws");
  return engine;
}

it.each<[SaveIndicatorState, (FileSaveOutcome | number)[]]>([
  ["saved", ["saved", "saved"]],
  ["error", ["saved", 403]],
  ["error", ["exam_late_save", 403]],
  ["exam_frozen", ["exam_late_save", "saved"]],
  ["conflict", ["conflict", 403]],
])("says %s after the answers %j, whichever came last", async (expected, answers) => {
  const engine = await saveFiles(answers);
  for (const reported of ["saved", "error", "conflict"] as const) {
    expect(readSaveState(engine, workspace, reported)).toBe(expected);
  }
  engine.dispose();
});

it("forgets a file that was deleted", async () => {
  const engine = await saveFiles(["conflict", 403, "saved"]);
  engine.unregisterFile("ws", "0");
  expect(readSaveState(engine, workspace, "conflict")).toBe("error");
  engine.unregisterFile("ws", "1");
  expect(readSaveState(engine, workspace, "conflict")).toBe("saved");
  engine.dispose();
});

it("shows a new attempt, but never instead of a conflict", async () => {
  const failed = await saveFiles([403]);
  expect(readSaveState(failed, workspace, "saving")).toBe("saving");
  failed.dispose();
  const conflict = await saveFiles(["conflict"]);
  expect(readSaveState(conflict, workspace, "saving")).toBe("conflict");
  conflict.dispose();
});

it("knows that the exam is over even if no file was sent", async () => {
  const engine = await saveFiles([]);
  expect(readSaveState(engine, { ...workspace, frozen: true }, "saved")).toBe("exam_frozen");
  expect(readSaveState(engine, workspace, "exam_frozen")).toBe("exam_frozen");
  engine.dispose();
});
