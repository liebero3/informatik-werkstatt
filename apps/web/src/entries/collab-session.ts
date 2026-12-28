import type { SaveEngine } from "@oide/client-core";
import {
  isStoredWebProject,
  type CollabHandoverRequestState,
  type CollabParticipant,
  type CollabRole,
  type ModuleKind,
  type WorkspaceFile,
} from "@oide/contracts";
import type { CollabSyncStatus } from "./collab-client.js";
import type { SaveIndicatorState } from "./save-status.js";
import type { HeldFile, SharedFileSet, SharedFilesState } from "./shared-file-set.js";

/** The pair session of the open workspace as the page shows it. */
export interface ActiveCollabSession {
  readonly workspaceId: string;
  readonly role: CollabRole;
  readonly participants: readonly CollabParticipant[];
  readonly hasTeacherGuest: boolean;
  readonly pendingHandover: CollabHandoverRequestState | null;
  readonly sessionNote: string;
  readonly syncStatus: CollabSyncStatus;
  readonly filesState: SharedFilesState;
}

const MODULES_WITH_SHARED_TEXT: ReadonlySet<ModuleKind> = new Set([
  "java",
  "python",
  "sql",
  "web",
]);

/**
 * Only plain text can be edited together. Blocks, diagrams and older web projects, which keep all
 * their pages in one file, are stored as JSON; merging two edits could make that unreadable.
 */
export function canShareFiles(moduleKind: ModuleKind, files: readonly WorkspaceFile[]): boolean {
  return (
    MODULES_WITH_SHARED_TEXT.has(moduleKind) &&
    !(moduleKind === "web" && files.some((file) => isStoredWebProject(file.content)))
  );
}

/** Timeouts, expired logins, rate limits and server errors pass; other refusals would only repeat. */
export function isTemporaryStatus(status: number): boolean {
  return status === 401 || status === 408 || status === 429 || status >= 500;
}

/** Whether the server does not want us in the session, unlike a break of the connection. */
export function isFinalRefusal(error: unknown): boolean {
  const status = (error as { readonly status?: unknown } | null)?.status;
  return typeof status === "number" && !isTemporaryStatus(status);
}

/**
 * The files as they are open here, once no save is running any more: a save that is still on its
 * way would collide with the same text sent by the session.
 */
export async function takeOverFiles(
  saveEngine: Pick<SaveEngine, "flushAll" | "getFileState">,
  workspaceId: string,
  readFiles: () => readonly WorkspaceFile[],
): Promise<readonly HeldFile[]> {
  for (;;) {
    await saveEngine.flushAll(workspaceId).catch(() => {});
    const states = readFiles().flatMap((file) => {
      const state =
        file.readOnly === true ? undefined : saveEngine.getFileState(workspaceId, file.id);
      return state === undefined ? [] : [state];
    });
    if (!states.some((state) => state.inFlight)) {
      return states.map(({ fileId, savedContent, content, expectedVersion, dirty }) => ({
        fileId,
        savedContent,
        content,
        version: expectedVersion,
        isInJournal: dirty,
      }));
    }
  }
}

/** After the session each file is saved alone again, beginning with what was not sent any more. */
export function handBackFiles(
  saveEngine: Pick<SaveEngine, "markDirty" | "registerFile" | "setSharedFiles">,
  shared: Pick<SharedFileSet, "list" | "workspaceId">,
): void {
  saveEngine.setSharedFiles(null);
  const { workspaceId } = shared;
  for (const { fileId, savedContent, content, version, unsent } of shared.list()) {
    saveEngine.registerFile({
      workspaceId,
      fileId,
      content: savedContent,
      version,
      priority: "practice_code",
    });
    if (unsent) {
      saveEngine.markDirty(workspaceId, fileId, content);
    }
  }
}

/** What the status bar says about the files of a pair session. */
export function describeSharedSaveState(state: SharedFilesState): SaveIndicatorState {
  switch (state) {
    case "synced":
      return "saved";
    case "pending":
      return "saving";
    case "retrying":
    case "refused":
      return "error";
  }
}
