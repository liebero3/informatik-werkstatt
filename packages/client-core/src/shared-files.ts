import type { TextOrigin } from "@oide/contracts";

/** A file that is kept in step with a pair session. */
export interface SharedFile {
  readonly fileId: string;
  readonly content: string;
  /** The text of the server at `version`. */
  readonly savedContent: string;
  /** The version the unsent text builds on. */
  readonly version: number;
  /** The number of the last edit made on this page, and the pages that began the unsent text. */
  readonly clientSeq: number;
  readonly formerOrigins: readonly TextOrigin[];
  /** Something typed here has not been confirmed by the server yet. */
  readonly unsent: boolean;
  /** Sending does not work at the moment. */
  readonly failed: boolean;
}

/**
 * Files of a workspace that a pair session saves update by update. The `SaveEngine` passes edits
 * of these files on and counts their unsent text as unsaved, but never saves them itself.
 */
export interface SharedFiles {
  readonly workspaceId: string;
  list(): readonly SharedFile[];
  get(fileId: string): SharedFile | undefined;
  setText(fileId: string, content: string): void;
  /**
   * Puts unsent text into the journal at once, because the page may be closed, and sends it.
   * Resolves when all of it is confirmed or has failed.
   */
  flush(): Promise<void>;
  /** The file is saved alone again, or is gone. */
  remove(fileId: string): void;
}
