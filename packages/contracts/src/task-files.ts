import type { OideTaskYamlV1 } from "./oide-yaml.js";
import type { AssignmentFileMode, AssignmentStarterFile } from "./workspace.js";

/** File of a task directory; `path` is relative to the directory that contains `oide.yaml`. */
export interface TaskSourceFile {
  readonly path: string;
  readonly content: string;
}

export type WithheldTaskFileReason =
  /** `files.solutionDir` */
  | "solution"
  /** `testing.misconceptionChecks[].dir`: wrong sample solutions that show what the tests look for */
  | "misconception_check"
  /** `exam.variantBDir` */
  | "exam_variant"
  /** `oide.yaml` itself; it names solution and hidden tests */
  | "manifest"
  /** `files.statement`; learners read it as the task text */
  | "statement"
  /** The path leads out of the task directory. */
  | "outside"
  /** The manifest does not mention the file. */
  | "unlisted";

export interface WithheldTaskFile {
  readonly path: string;
  readonly reason: WithheldTaskFileReason;
}

export interface TaskFileConflict {
  /** Path of the kept file in the workspace. */
  readonly path: string;
  readonly keptSource: string;
  readonly droppedSource: string;
}

export interface TaskFileMapping {
  /** Ready for `AssignmentInput.starterFiles`. */
  readonly starterFiles: readonly AssignmentStarterFile[];
  readonly withheld: readonly WithheldTaskFile[];
  readonly conflicts: readonly TaskFileConflict[];
}

type TaskFileSections = Pick<OideTaskYamlV1, "files"> &
  Partial<Pick<OideTaskYamlV1, "testing" | "exam">>;

const MANIFEST_FILE_NAMES: ReadonlySet<string> = new Set(["oide.yaml", "oide.yml", "oide.json"]);

const MODE_RANK: Readonly<Record<AssignmentFileMode, number>> = {
  editable: 0,
  readonly: 1,
  hidden: 2,
};

function comparablePath(path: string): string {
  return path.normalize("NFC").toLowerCase();
}

/** Ignores upper/lower case and Unicode spelling; `` is the task directory itself. */
function isInside(path: string, dir: string): boolean {
  const [inner, outer] = [comparablePath(path), comparablePath(dir)];
  return outer === "" || inner === outer || inner.startsWith(`${outer}/`);
}

/**
 * Same file, or one path is a folder of the other. Ignores upper/lower case and Unicode spelling,
 * so `queuetest.java` cannot pose as the protected `QueueTest.java`.
 */
export function pathsCollide(a: string, b: string): boolean {
  return a !== "" && b !== "" && (isInside(a, b) || isInside(b, a));
}

/** `./starter/` -> `starter`, `.` -> ``; undefined if the path leads out of the task directory. */
function normalizeTaskPath(raw: string): string | undefined {
  const path = raw.replaceAll("\\", "/");
  const segments = path.split("/").filter((segment) => segment !== "" && segment !== ".");
  return path.startsWith("/") || /^[a-z]:/i.test(path) || segments.includes("..")
    ? undefined
    : segments.join("/");
}

/**
 * Maps the directories of an `oide.yaml` task to the files of an assignment:
 * `starterDir` becomes editable, a test tier with `visibleToStudents: true` read-only, every other
 * tier hidden. The path in the workspace is relative to that directory.
 *
 * Nothing is handed out by accident: solution, misconception checks, exam variant and manifest are
 * always withheld, even inside a starter or test directory, and so is every file the manifest does
 * not mention. If a file lies in several directories, the innermost one decides; for the same
 * directory, or two files whose target paths collide, the stricter mode wins. Paths that lead out
 * of the task directory are withheld as well; if the manifest itself has such a path for something
 * that must be withheld, nothing is handed out.
 */
export function mapTaskFilesToAssignment(
  task: TaskFileSections,
  sourceFiles: readonly TaskSourceFile[],
): TaskFileMapping {
  const never: {
    readonly dir: string | undefined;
    readonly reason: WithheldTaskFileReason;
  }[] = [];
  if (task.files.solutionDir !== undefined) {
    never.push({ dir: normalizeTaskPath(task.files.solutionDir), reason: "solution" });
  }
  for (const check of task.testing?.misconceptionChecks ?? []) {
    never.push({ dir: normalizeTaskPath(check.dir), reason: "misconception_check" });
  }
  if (task.exam?.variantBDir !== undefined) {
    never.push({ dir: normalizeTaskPath(task.exam.variantBDir), reason: "exam_variant" });
  }
  const statement =
    task.files.statement === undefined ? undefined : normalizeTaskPath(task.files.statement);

  const roots = [
    { rawDir: task.files.starterDir, mode: "editable" as const },
    ...(task.testing?.tiers ?? []).map((tier) => ({
      rawDir: tier.dir,
      mode: tier.visibleToStudents ? ("readonly" as const) : ("hidden" as const),
    })),
  ].flatMap(({ rawDir, mode }) => {
    const dir = normalizeTaskPath(rawDir);
    return dir === undefined ? [] : [{ dir, mode }];
  });
  roots.sort(
    (a, b) =>
      comparablePath(b.dir).length - comparablePath(a.dir).length ||
      MODE_RANK[b.mode] - MODE_RANK[a.mode],
  );

  const withheldReason = (path: string): WithheldTaskFileReason | undefined => {
    if (MANIFEST_FILE_NAMES.has(path.slice(path.lastIndexOf("/") + 1).toLowerCase())) {
      return "manifest";
    }
    if (statement !== undefined && comparablePath(path) === comparablePath(statement)) {
      return "statement";
    }
    return never.find(({ dir }) => dir === undefined || isInside(path, dir))?.reason;
  };

  const withheld: WithheldTaskFile[] = [];
  const conflicts: TaskFileConflict[] = [];
  let kept: readonly {
    readonly path: string;
    readonly source: string;
    readonly content: string;
    readonly mode: AssignmentFileMode;
  }[] = [];
  for (const file of sourceFiles) {
    const source = normalizeTaskPath(file.path);
    if (source === undefined) {
      withheld.push({ path: file.path, reason: "outside" });
      continue;
    }
    if (source === "") {
      // The task directory itself is not a file.
      withheld.push({ path: file.path, reason: "unlisted" });
      continue;
    }
    const reason = withheldReason(source);
    const root =
      reason === undefined ? roots.find(({ dir }) => isInside(source, dir)) : undefined;
    if (root === undefined) {
      withheld.push({ path: source, reason: reason ?? "unlisted" });
      continue;
    }
    const segments = source.split("/");
    const depth = root.dir === "" ? 0 : root.dir.split("/").length;
    // A tier may name a single file instead of a directory.
    const path = segments.slice(Math.min(depth, segments.length - 1)).join("/");
    const candidate = { path, source, content: file.content, mode: root.mode };
    // Two editable files may differ in upper and lower case only; learners could do the same.
    const rivals = kept.filter(
      (other) =>
        other.path === path ||
        ((other.mode !== "editable" || candidate.mode !== "editable") &&
          pathsCollide(other.path, path)),
    );
    const winner = rivals.find(({ mode }) => MODE_RANK[mode] >= MODE_RANK[candidate.mode]);
    if (winner !== undefined) {
      conflicts.push({ path: winner.path, keptSource: winner.source, droppedSource: source });
      continue;
    }
    kept = [...kept.filter((other) => !rivals.includes(other)), candidate];
    for (const rival of rivals) {
      conflicts.push({ path, keptSource: source, droppedSource: rival.source });
    }
  }

  return {
    starterFiles: kept.map(({ path, content, mode }) =>
      mode === "editable" ? { path, content } : { path, content, mode },
    ),
    withheld,
    conflicts,
  };
}
