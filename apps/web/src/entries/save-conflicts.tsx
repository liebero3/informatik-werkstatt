import { useCallback, useMemo, useRef, useState } from "preact/hooks";
import type { SaveConflictEvent, SaveEngine } from "@oide/client-core";
import {
  OIDE_API_PREFIX,
  isStoredWebProject,
  type ModuleKind,
  type ThemeId,
  type WorkspaceDetail,
  type WorkspaceFile,
} from "@oide/contracts";
import { parseWebProjectDocument } from "@oide/edu-modules/meta";
import { SaveConflictDialog, type SaveConflictChoice } from "@oide/ui";
import {
  createCopyStore,
  storeOwnCopy,
  type ApiFetch,
  type StoreCopy,
} from "./task-file-refresh.js";
import { MODULES_WITHOUT_TEXT, formatTimeDe, type UnsavedText } from "./unsaved-text.js";

/** A file whose text was refused because the server has a version from somewhere else. */
export interface SaveConflict {
  readonly workspaceId: string;
  readonly fileId: string;
  readonly serverContent: string;
  readonly serverVersion: number;
}

/** When both versions were written; only known for text found while opening the workspace. */
export interface ConflictTimes {
  readonly fileId: string;
  readonly ownText: string;
  readonly ownTime: string;
  readonly serverVersion: number;
  readonly otherTime: string;
}

export interface SaveConflicts {
  readonly list: readonly SaveConflict[];
  readonly times: readonly ConflictTimes[];
  readonly isOpen: boolean;
  /** Forgets the previous workspace. */
  readonly start: (workspace: WorkspaceDetail, unsaved: readonly UnsavedText[]) => void;
  /** Opens the dialog, unless this very conflict was already put off. */
  readonly report: (event: SaveConflictEvent) => void;
  readonly open: () => void;
  readonly putOff: () => void;
  readonly settle: (conflict: SaveConflict) => void;
}

export function useSaveConflicts(): SaveConflicts {
  const [list, setList] = useState<readonly SaveConflict[]>([]);
  const [times, setTimes] = useState<readonly ConflictTimes[]>([]);
  const [isOpen, setIsOpen] = useState(false);
  const listRef = useRef(list);

  const show = useCallback((next: readonly SaveConflict[], isOpenNext: boolean) => {
    listRef.current = next;
    setList(next);
    setIsOpen(isOpenNext);
  }, []);
  const start = useCallback(
    (workspace: WorkspaceDetail, unsaved: readonly UnsavedText[]) => {
      show([], false);
      setTimes(
        workspace.files.flatMap((file) => {
          const item = unsaved.find((candidate) => candidate.fileId === file.id);
          return item === undefined
            ? []
            : [
                {
                  fileId: file.id,
                  ownText: item.content,
                  ownTime: formatTimeDe(item.typedAt),
                  serverVersion: file.version,
                  otherTime: formatTimeDe(file.updatedAt),
                },
              ];
        }),
      );
    },
    [show],
  );
  const report = useCallback(
    ({ workspaceId, fileId, serverContent, serverVersion }: SaveConflictEvent) => {
      const isKnown = listRef.current.some(
        (conflict) => conflict.fileId === fileId && conflict.serverVersion === serverVersion,
      );
      if (serverContent !== undefined && !isKnown) {
        const others = listRef.current.filter((conflict) => conflict.fileId !== fileId);
        show([...others, { workspaceId, fileId, serverContent, serverVersion }], true);
      }
    },
    [show],
  );
  const open = useCallback(() => setIsOpen(true), []);
  const putOff = useCallback(() => setIsOpen(false), []);
  const settle = useCallback((settled: SaveConflict) => {
    listRef.current = listRef.current.filter((conflict) => conflict !== settled);
    setList(listRef.current);
  }, []);
  return useMemo(
    () => ({ list, times, isOpen, start, report, open, putOff, settle }),
    [isOpen, list, open, putOff, report, settle, start, times],
  );
}

/** The first conflict of the workspace that still waits for a decision. */
export function findOpenConflict(
  list: readonly SaveConflict[],
  saveEngine: Pick<SaveEngine, "getFileState">,
  workspaceId: string | undefined,
): SaveConflict | undefined {
  return list.find(
    (conflict) =>
      conflict.workspaceId === workspaceId &&
      saveEngine.getFileState(conflict.workspaceId, conflict.fileId)?.lastFailureKind ===
        "conflict",
  );
}

export interface ResolveConflictOptions {
  readonly conflict: SaveConflict;
  readonly choice: SaveConflictChoice;
  readonly filePath: string;
  readonly saveEngine: Pick<
    SaveEngine,
    "flushFile" | "getFileState" | "registerFile" | "resolveConflict"
  >;
  /** Puts what the server has now into the history. */
  readonly storeServerState: () => Promise<boolean>;
  readonly storeCopy: StoreCopy;
  /** Shows the version of the server, and the copy of the own text if there is one. */
  readonly showServerText: (conflict: SaveConflict, copy: WorkspaceFile | null) => void;
}

/**
 * Carries out the choice. The version that loses is stored first unless the learner discards it,
 * so a failure in between changes nothing. Returns `false` if nothing was done.
 */
export async function resolveSaveConflict(options: ResolveConflictOptions): Promise<boolean> {
  const { conflict, choice, saveEngine } = options;
  const { workspaceId, fileId, serverContent, serverVersion } = conflict;
  const readOwnText = () => {
    const state = saveEngine.getFileState(workspaceId, fileId);
    return state?.lastFailureKind === "conflict" ? state.content : undefined;
  };
  const ownText = readOwnText();
  if (ownText === undefined) {
    return true;
  }

  let copy: WorkspaceFile | null = null;
  if (choice === "mine" && !(await options.storeServerState())) {
    return false;
  }
  if (choice === "both") {
    copy = await storeOwnCopy({ path: options.filePath, content: ownText }, options.storeCopy);
    if (copy === null) {
      return false;
    }
  }
  const latestText = readOwnText();
  if (latestText === undefined) {
    // The task was left or its files were replaced in the meantime.
    return true;
  }

  if (choice === "mine") {
    saveEngine.resolveConflict(workspaceId, fileId, latestText, serverVersion, serverContent);
    void saveEngine.flushFile(workspaceId, fileId);
    return true;
  }
  if (copy !== null) {
    saveEngine.registerFile({
      workspaceId,
      fileId: copy.id,
      content: copy.content,
      version: copy.version,
    });
  }
  saveEngine.registerFile({ workspaceId, fileId, content: serverContent, version: serverVersion });
  options.showServerText(conflict, copy);
  return true;
}

/** Kinds that can open the copy of a file as well. */
const MODULES_WITH_COPIES: ReadonlySet<ModuleKind> = new Set([
  "java",
  "python",
  "sql",
  "struktogramm",
  "web",
]);

/** A copy of a whole web project (`oide.web.v1`) would only open as its raw data. */
export function canKeepCopy(moduleKind: ModuleKind, ownText: string): boolean {
  return (
    MODULES_WITH_COPIES.has(moduleKind) && !(moduleKind === "web" && isStoredWebProject(ownText))
  );
}

/** What learners know as their text; `null` if there is none, as with blocks and diagrams. */
export function toReadableText(moduleKind: ModuleKind, content: string): string | null {
  if (MODULES_WITHOUT_TEXT.has(moduleKind) || moduleKind === "struktogramm") {
    return null;
  }
  if (moduleKind !== "web" || !isStoredWebProject(content)) {
    return content;
  }
  // Older web projects keep all their pages in one file.
  try {
    return parseWebProjectDocument(content)
      .files.map((page) => `${page.path}:\n${page.content}`)
      .join("\n\n");
  } catch {
    return content;
  }
}

/** Passes requests on and remembers whether the server refused the last one. */
export function watchRefusals(apiFetch: ApiFetch): {
  readonly request: ApiFetch;
  readonly describeFailure: () => string;
} {
  let isRefused = false;
  return {
    request: async (path, init) => {
      isRefused = false;
      const response = await apiFetch(path, init);
      isRefused = response.status >= 400 && response.status < 500;
      return response;
    },
    describeFailure: () =>
      isRefused
        ? "Der Server hat das abgelehnt, es wurde nichts verändert. Wähle eine andere Möglichkeit oder frage deine Lehrkraft."
        : "Das hat nicht geklappt, es wurde nichts verändert. Prüfe die Verbindung und versuche es noch einmal.",
  };
}

export interface SaveConflictPanelProps {
  readonly conflict: SaveConflict;
  readonly times: readonly ConflictTimes[];
  readonly filePath: string;
  readonly moduleKind: ModuleKind;
  readonly saveEngine: SaveEngine;
  readonly apiFetch: ApiFetch;
  readonly theme: ThemeId;
  readonly profileId: string;
  readonly motionMode: "reduce" | "normal";
  readonly showServerText: ResolveConflictOptions["showServerText"];
  readonly onSettled: (conflict: SaveConflict) => void;
  readonly onLater: () => void;
}

export function SaveConflictPanel({
  conflict,
  times,
  filePath,
  moduleKind,
  saveEngine,
  apiFetch,
  theme,
  profileId,
  motionMode,
  showServerText,
  onSettled,
  onLater,
}: SaveConflictPanelProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { workspaceId, fileId, serverContent, serverVersion } = conflict;
  const ownText = saveEngine.getFileState(workspaceId, fileId)?.content ?? "";
  const known = times.find(
    (entry) =>
      entry.fileId === fileId &&
      entry.ownText === ownText &&
      entry.serverVersion === serverVersion,
  );

  const own = toReadableText(moduleKind, ownText);
  const other = toReadableText(moduleKind, serverContent);

  const choose = async (choice: SaveConflictChoice) => {
    setBusy(true);
    setError(null);
    const { request, describeFailure } = watchRefusals(apiFetch);
    const isDone = await resolveSaveConflict({
      conflict,
      choice,
      filePath,
      saveEngine,
      storeServerState: async () => {
        const response = await request(
          `${OIDE_API_PREFIX}/workspaces/${encodeURIComponent(workspaceId)}/snapshots`,
          {
            method: "POST",
            body: JSON.stringify({ label: "Andere Fassung nach Konflikt", reason: "manual" }),
          },
        ).catch(() => null);
        return response?.ok === true;
      },
      storeCopy: createCopyStore(request, workspaceId),
      showServerText,
    }).catch(() => false);
    setBusy(false);
    if (isDone) {
      onSettled(conflict);
    } else {
      setError(describeFailure());
    }
  };

  return (
    <SaveConflictDialog
      filePath={filePath}
      texts={own !== null && other !== null ? { own, other } : null}
      canKeepBoth={canKeepCopy(moduleKind, ownText)}
      {...(known !== undefined ? { ownTime: known.ownTime, otherTime: known.otherTime } : {})}
      busy={busy}
      error={error}
      theme={theme}
      profileId={profileId}
      motionMode={motionMode}
      onChoose={(choice) => void choose(choice)}
      onLater={onLater}
    />
  );
}
