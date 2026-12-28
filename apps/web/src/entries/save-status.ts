import type { SaveEngine } from "@oide/client-core";

export type SaveIndicatorState =
  | "idle"
  | "saving"
  | "saved"
  | "conflict"
  | "exam_frozen"
  | "error";

/**
 * What the status bar says about the open workspace. The save engine alone knows which files are
 * not saved; `reported` only adds that the learner has just typed or asked for another attempt
 * (`saving`), or that the server refused something else because the exam is over (`exam_frozen`).
 */
export function readSaveState(
  saveEngine: Pick<SaveEngine, "getFailureKind" | "hasRetryableDirtyChanges">,
  workspace: { readonly id: string; readonly frozen: boolean },
  reported: SaveIndicatorState,
): SaveIndicatorState {
  const failure = saveEngine.getFailureKind(workspace.id);
  if (failure === "conflict") {
    return "conflict";
  }
  if (saveEngine.hasRetryableDirtyChanges(workspace.id)) {
    return failure === "error" && reported !== "saving" ? "error" : "saving";
  }
  const isExamOver = workspace.frozen || failure === "frozen" || reported === "exam_frozen";
  return isExamOver ? "exam_frozen" : "saved";
}
