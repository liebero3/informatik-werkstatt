import type { SaveEngine } from "@oide/client-core";
import {
  OIDE_API_PREFIX,
  isStoredWebProject,
  pickMainProgram,
  type ModuleKind,
  type WorkspaceFile,
  type WorkspaceFileMutationResponse,
} from "@oide/contracts";

/**
 * Brings the open files in line with the server after the teacher changed read-only files of the
 * assignment (#186). Text in editable files is never touched: what the learner typed wins.
 */
export interface TaskFileRefreshInput {
  readonly local: readonly WorkspaceFile[];
  readonly server: readonly WorkspaceFile[];
  /** Ids that were open when the server was asked; later ones were created in the meantime. */
  readonly requestedIds: ReadonlySet<string>;
  /** Text that has not reached the server yet. */
  readonly readUnsavedText: (fileId: string) => string | undefined;
}

export interface TaskFileRescue {
  readonly fileId: string;
  readonly path: string;
  readonly content: string;
}

export interface TaskFileRefreshPlan {
  readonly files: readonly WorkspaceFile[];
  /** Files whose text and version now come from the server. */
  readonly adopted: readonly WorkspaceFile[];
  readonly removedIds: readonly string[];
  /** Unsaved text whose file is locked or gone. Shown read-only until a copy is stored. */
  readonly rescue: readonly TaskFileRescue[];
  /** Read-only files that were added, replaced, removed or unlocked. */
  readonly changedPaths: readonly string[];
  /** Files of the learner that made room for a read-only file. */
  readonly movedAside: readonly { readonly from: string; readonly to: string }[];
}

const OWN_COPY_PATTERN = /\.eigene-fassung(-\d+)?\.txt$/;

/** Same names as the server uses when it moves a file aside. */
export function ownCopyPath(path: string, attempt: number): string {
  const suffix = `.eigene-fassung${attempt === 1 ? "" : `-${attempt}`}.txt`;
  const base = path.replace(/^\.+/, "").replaceAll("/", "-");
  return `${base.slice(0, 120 - suffix.length)}${suffix}`;
}

export function planTaskFileRefresh(input: TaskFileRefreshInput): TaskFileRefreshPlan {
  const localById = new Map(input.local.map((file) => [file.id, file]));
  const serverIds = new Set(input.server.map((file) => file.id));
  const files: WorkspaceFile[] = [];
  const adopted: WorkspaceFile[] = [];
  const removedIds: string[] = [];
  const rescue: TaskFileRescue[] = [];
  const changedPaths: string[] = [];
  const movedAside: { from: string; to: string }[] = [];

  const keepUntilRescued = (file: WorkspaceFile, content: string): void => {
    files.push({ ...file, content, readOnly: true });
    rescue.push({ fileId: file.id, path: file.path, content });
  };

  for (const next of input.server) {
    const current = localById.get(next.id);
    const unsaved = input.readUnsavedText(next.id);
    if (
      current !== undefined &&
      unsaved !== undefined &&
      (next.readOnly === true || current.readOnly === true)
    ) {
      keepUntilRescued(current, unsaved);
      continue;
    }
    if (current !== undefined && current.readOnly !== true && next.readOnly !== true) {
      files.push({ ...next, content: unsaved ?? current.content, version: current.version });
      if (next.path !== current.path && OWN_COPY_PATTERN.test(next.path)) {
        movedAside.push({ from: current.path, to: next.path });
      }
      continue;
    }
    files.push(next);
    if (
      current === undefined ||
      current.content !== next.content ||
      current.version !== next.version ||
      current.path !== next.path ||
      current.readOnly !== next.readOnly
    ) {
      adopted.push(next);
      if (next.readOnly === true || current?.readOnly === true) {
        changedPaths.push(next.path);
      }
    }
  }

  for (const current of input.local) {
    if (serverIds.has(current.id)) {
      continue;
    }
    const unsaved = input.readUnsavedText(current.id);
    if (!input.requestedIds.has(current.id)) {
      files.push(current);
    } else if (unsaved !== undefined) {
      keepUntilRescued(current, unsaved);
    } else {
      removedIds.push(current.id);
      if (current.readOnly === true && !changedPaths.includes(current.path)) {
        changedPaths.push(current.path);
      }
    }
  }

  return { files, adopted, removedIds, rescue, changedPaths, movedAside };
}

/** Replaces a file whose text was rescued by the version of the server and adds the copy. */
function finishRescue(
  local: readonly WorkspaceFile[],
  next: WorkspaceFile | undefined,
  fileId: string,
  copy: WorkspaceFile,
): Pick<TaskFileRefreshPlan, "files" | "adopted" | "removedIds"> {
  const files = local.flatMap((file) => {
    if (file.id === copy.id) {
      return [];
    }
    if (file.id !== fileId) {
      return [file];
    }
    return next === undefined ? [] : [next];
  });
  return {
    files: [...files, copy],
    adopted: next === undefined ? [copy] : [next, copy],
    // Also if the file stays: the rescued text must not be saved or restored any more.
    removedIds: [fileId],
  };
}

export type StoreCopy = (
  path: string,
  content: string,
) => Promise<WorkspaceFile | "taken" | "failed">;

export type ApiFetch = (path: string, init?: RequestInit) => Promise<Response>;

/** Adds files to a workspace on the server. */
export function createCopyStore(apiFetch: ApiFetch, workspaceId: string): StoreCopy {
  const url = `${OIDE_API_PREFIX}/workspaces/${encodeURIComponent(workspaceId)}/files`;
  return async (path, content) => {
    const response = await apiFetch(url, {
      method: "POST",
      body: JSON.stringify({ path, content }),
    }).catch(() => null);
    if (response?.ok !== true) {
      return response?.status === 409 ? "taken" : "failed";
    }
    return ((await response.json()) as WorkspaceFileMutationResponse).file ?? "failed";
  };
}

export interface TaskFileRefreshOptions {
  readonly workspaceId: string;
  readonly server: readonly WorkspaceFile[];
  readonly requestedIds: ReadonlySet<string>;
  readonly saveEngine: Pick<SaveEngine, "getFileState" | "registerFile" | "unregisterFile">;
  /** The files as they are open right now, including what was typed in the meantime. */
  readonly readFiles: () => readonly WorkspaceFile[];
  readonly show: (files: readonly WorkspaceFile[], adopted: readonly WorkspaceFile[]) => void;
  /** Stores a new own file on the server. */
  readonly storeCopy: StoreCopy;
  readonly isStillOpen: () => boolean;
}

/**
 * Carries out the refresh. The save engine always learns about a change before the learner sees
 * it, so every file on the screen can be typed into at once. Returns the notice for the learner.
 */
export async function refreshTaskFiles(options: TaskFileRefreshOptions): Promise<string | null> {
  const { workspaceId, server, saveEngine } = options;
  const commit = ({
    files,
    adopted,
    removedIds,
  }: Pick<TaskFileRefreshPlan, "files" | "adopted" | "removedIds">): void => {
    for (const fileId of removedIds) {
      saveEngine.unregisterFile(workspaceId, fileId);
    }
    for (const file of adopted) {
      saveEngine.registerFile({
        workspaceId,
        fileId: file.id,
        content: file.content,
        version: file.version,
        priority: "practice_code",
      });
    }
    options.show(files, adopted);
  };

  const plan = planTaskFileRefresh({
    local: options.readFiles(),
    server,
    requestedIds: options.requestedIds,
    readUnsavedText: (fileId) => {
      const state = saveEngine.getFileState(workspaceId, fileId);
      return state?.dirty === true ? state.content : undefined;
    },
  });
  // Locks first, so nobody goes on typing into a file that cannot be saved any more.
  commit(plan);

  const changedPaths = new Set(plan.changedPaths);
  const deletedPaths: string[] = [];
  const movedAside = [...plan.movedAside];
  const unrescuedPaths: string[] = [];
  for (const item of plan.rescue) {
    const copy = await storeOwnCopy(item, options.storeCopy);
    if (!options.isStillOpen()) {
      return null;
    }
    if (copy === null) {
      unrescuedPaths.push(item.path);
      continue;
    }
    const next = server.find((file) => file.id === item.fileId);
    commit(finishRescue(options.readFiles(), next, item.fileId, copy));
    if (next === undefined) {
      deletedPaths.push(item.path);
    } else {
      changedPaths.add(next.path);
    }
    movedAside.push({ from: item.path, to: copy.path });
  }
  return describeTaskFileChanges({
    changedPaths: [...changedPaths],
    deletedPaths,
    movedAside,
    unrescuedPaths,
  });
}

export async function storeOwnCopy(
  item: Pick<TaskFileRescue, "path" | "content">,
  storeCopy: StoreCopy,
): Promise<WorkspaceFile | null> {
  for (let attempt = 1; attempt <= 20; attempt += 1) {
    const copy = await storeCopy(ownCopyPath(item.path, attempt), item.content);
    if (copy !== "taken") {
      return copy === "failed" ? null : copy;
    }
  }
  return null;
}

/** The file learners work in; rather a program than notes or a kept `….eigene-fassung.txt`. */
export function findOwnFile(
  files: readonly WorkspaceFile[],
  moduleKind: ModuleKind,
): WorkspaceFile | undefined {
  const own = files.filter(
    (file) => file.readOnly !== true && file.hiddenFromStudents !== true,
  );
  // Learners who worked on a stored web project have all their files in there.
  const storedWebProject =
    moduleKind === "web" ? own.find((file) => isStoredWebProject(file.content)) : undefined;
  return storedWebProject ?? pickMainProgram(moduleKind, own) ?? own[0];
}

/** The file learners start in: read-only files are for reference. */
export function pickInitialFile(
  files: readonly WorkspaceFile[],
  moduleKind: ModuleKind,
): WorkspaceFile | null {
  return (
    findOwnFile(files, moduleKind) ??
    files.find((file) => file.hiddenFromStudents !== true) ??
    files[0] ??
    null
  );
}

function quoteList(paths: readonly string[]): string {
  return paths.map((path) => `„${path}“`).join(", ");
}

/** German notice for the learner, or `null` if nothing visible changed. */
export function describeTaskFileChanges(changes: {
  readonly changedPaths: readonly string[];
  /** Deleted while the reader was typing, by whomever. */
  readonly deletedPaths: readonly string[];
  readonly movedAside: readonly { readonly from: string; readonly to: string }[];
  readonly unrescuedPaths: readonly string[];
}): string | null {
  if (changes.unrescuedPaths.length > 0) {
    return `${quoteList(changes.unrescuedPaths)} ist jetzt schreibgeschützt. Dein letzter Text ist noch nicht gespeichert. Lass diese Seite offen und wähle „Erneut speichern“.`;
  }
  const sentences = [
    // Teachers read this as well.
    ...(changes.changedPaths.length > 0
      ? [`Die Lehrkraft hat Dateien dieser Aufgabe geändert: ${quoteList(changes.changedPaths)}.`]
      : []),
    ...changes.deletedPaths.map((path) => `„${path}“ wurde gelöscht.`),
    ...changes.movedAside.map(
      ({ from, to }) => `Dein Text aus „${from}“ liegt jetzt in „${to}“.`,
    ),
  ];
  return sentences.length === 0 ? null : sentences.join(" ");
}
