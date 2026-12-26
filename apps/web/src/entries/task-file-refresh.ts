import { isProgramFile, type ModuleKind, type WorkspaceFile } from "@oide/contracts";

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
    if (next.readOnly === true && current !== undefined && unsaved !== undefined) {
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

/** The file learners work in; rather a program than notes or a kept `….eigene-fassung.txt`. */
export function findOwnFile(
  files: readonly WorkspaceFile[],
  moduleKind: ModuleKind,
): WorkspaceFile | undefined {
  const own = files.filter(
    (file) => file.readOnly !== true && file.hiddenFromStudents !== true,
  );
  return own.find((file) => isProgramFile(moduleKind, file.path)) ?? own[0];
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
  readonly movedAside: readonly { readonly from: string; readonly to: string }[];
  readonly unrescuedPaths: readonly string[];
}): string | null {
  if (changes.unrescuedPaths.length > 0) {
    return `${quoteList(changes.unrescuedPaths)} ist jetzt schreibgeschützt. Dein letzter Text ist noch nicht gespeichert. Lass diese Seite offen und wähle unten „Erneut speichern“.`;
  }
  const kept = changes.movedAside.map(
    ({ from, to }) => `Dein Text aus „${from}“ liegt jetzt in „${to}“.`,
  );
  if (changes.changedPaths.length === 0) {
    return kept.length === 0 ? null : kept.join(" ");
  }
  return [
    `Deine Lehrkraft hat Dateien dieser Aufgabe geändert: ${quoteList(changes.changedPaths)}.`,
    ...kept,
  ].join(" ");
}
