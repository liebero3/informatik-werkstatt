import type {
  CollabHandoverRequestState,
  CollabParticipant,
  CollabRole,
} from "@oide/contracts";
import type { CollabSyncStatus } from "./collab-client.js";
import type { SharedFilesState } from "./shared-file-set.js";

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

/** Timeouts, expired logins, rate limits and server errors pass; other refusals would only repeat. */
export function isTemporaryStatus(status: number): boolean {
  return status === 401 || status === 408 || status === 429 || status >= 500;
}

/** Whether the server does not want us in the session, unlike a break of the connection. */
export function isFinalRefusal(error: unknown): boolean {
  const status = (error as { readonly status?: unknown } | null)?.status;
  return typeof status === "number" && !isTemporaryStatus(status);
}
