import type { DirtyJournal, SaveEngine } from "@oide/client-core";
import type { ModuleKind, TextOrigin, WorkspaceDetail } from "@oide/contracts";

/** Drawn, not written: the stored data is nothing a learner could read or compare. */
export const MODULES_WITHOUT_TEXT: ReadonlySet<ModuleKind> = new Set(["blocks", "automata"]);

/** Text typed in this browser that is not part of what the server has just delivered. */
export interface UnsavedText {
  readonly fileId: string;
  readonly path: string;
  readonly content: string;
  /** The version of the server the text was based on, and its text. */
  readonly expectedVersion: number;
  readonly savedContent: string;
  /** The pages it was typed on. */
  readonly formerOrigins: readonly TextOrigin[];
  readonly typedAt: number;
  /** Put back without a question, so the learner is told. A conflict has a dialog of its own. */
  readonly isAnnounced: boolean;
}

/**
 * A browser whose storage never answers must not keep the task from opening. Slow storage gets
 * enough time, because the next edit replaces an entry that was not read.
 */
export const JOURNAL_TIMEOUT_MS = 10_000;

/**
 * Finds the unsaved text of a workspace that has just been loaded. The journal belongs to one
 * account, so nobody else's text can turn up here.
 */
export async function readUnsavedText(
  journal: DirtyJournal,
  workspace: Pick<WorkspaceDetail, "id" | "files">,
): Promise<readonly UnsavedText[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<readonly []>((resolve) => {
    timer = setTimeout(() => resolve([]), JOURNAL_TIMEOUT_MS);
  });
  const entries = await Promise.race([
    journal.listForWorkspace(workspace.id).catch(() => []),
    timeout,
  ]);
  clearTimeout(timer);

  return entries.flatMap((entry) => {
    const file = workspace.files.find((candidate) => candidate.id === entry.fileId);
    if (file === undefined) {
      return [];
    }
    if (file.content === entry.content) {
      // The last save arrived after all, only the page did not live to see the answer.
      void journal.delete(entry.workspaceId, entry.fileId).catch(() => {});
      return [];
    }
    return [
      {
        fileId: file.id,
        path: file.path,
        content: entry.content,
        expectedVersion: entry.expectedVersion,
        // Without a base, a pair session puts both texts one behind the other. Nothing gets lost.
        savedContent:
          entry.savedContent ?? (entry.expectedVersion === file.version ? file.content : ""),
        formerOrigins: [
          { clientSessionId: entry.clientSessionId, clientSeq: entry.clientSeq },
          ...(entry.formerOrigins ?? []),
        ],
        typedAt: entry.updatedAt,
        isAnnounced: entry.expectedVersion === file.version,
      },
    ];
  });
}

/**
 * Finds what was typed while the server was still restoring an older state. That text goes on as
 * if the restore came from another device, so the conflict dialog asks which one counts. Blocks and
 * automata cannot be compared there; for them the restored state replaces everything.
 */
export function collectNewerText(
  saveEngine: Pick<SaveEngine, "getFileState">,
  restored: Pick<WorkspaceDetail, "id" | "files" | "moduleKind">,
): readonly UnsavedText[] {
  if (MODULES_WITHOUT_TEXT.has(restored.moduleKind)) {
    return [];
  }
  return restored.files.flatMap((file) => {
    const state = saveEngine.getFileState(restored.id, file.id);
    if (state === undefined || (!state.dirty && state.expectedVersion <= file.version)) {
      return [];
    }
    return [
      {
        fileId: file.id,
        path: file.path,
        content: state.content,
        expectedVersion: state.expectedVersion,
        savedContent: state.savedContent,
        formerOrigins: state.formerOrigins,
        typedAt: Date.now(),
        isAnnounced: false,
      },
    ];
  });
}

/** The workspace as it was open in the closed tab: with the unsaved text and its old version. */
export function withUnsavedText(
  workspace: WorkspaceDetail,
  unsaved: readonly UnsavedText[],
): WorkspaceDetail {
  const byId = new Map(unsaved.map((item) => [item.fileId, item]));
  return {
    ...workspace,
    files: workspace.files.map((file) => {
      const item = byId.get(file.id);
      return item === undefined
        ? file
        : { ...file, content: item.content, version: item.expectedVersion };
    }),
  };
}

export function formatTimeDe(time: number | string, now: Date = new Date()): string {
  const date = new Date(time);
  const isToday = date.toDateString() === now.toDateString();
  const formatted = date.toLocaleString("de-DE", {
    ...(isToday ? {} : { day: "numeric", month: "long" }),
    hour: "2-digit",
    minute: "2-digit",
  });
  return `${formatted} Uhr`;
}

/**
 * Tells what was put back; `null` if there is nothing to tell. Text based on an older version is
 * left out, because the conflict dialog asks about it.
 */
export function describeUnsavedText(
  unsaved: readonly UnsavedText[],
  isExamOver: boolean,
  now: Date = new Date(),
): string | null {
  const names = unsaved
    .filter((item) => item.isAnnounced || isExamOver)
    .map((item) => `„${item.path}“ (${formatTimeDe(item.typedAt, now)})`);
  if (names.length === 0) {
    return null;
  }
  return isExamOver
    ? `Dein letzter Text in ${names.join(", ")} kam nicht vor dem Ende der Klausur an. Er wird jetzt als verspätet nachgereicht.`
    : `Dein letzter Text in ${names.join(", ")} war noch nicht gespeichert. Er ist jetzt wieder da.`;
}
